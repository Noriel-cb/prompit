// prompit_preview.ts
// Previews and the render child. One preview port per open project, its headers and CSP, the fenced path a render's marked requests take, and the headless Chrome that looks at a page and hands back sentences. They call each other, so they live together.
//
// Moved out of prompit_server.ts byte-for-byte (v11.59). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { IS_WIN, isFile, joinPath, statSafe, isFilesystemRoot, normAbs, baseName, readTextCapped, sha256HexBytes } from "./prompit_core.ts";
import { systemRoot, lowTmpDir, loadPty, spawnScoped, RENDER_DIR, renderCapUnavailable } from "./prompit_sandbox.ts";
import { type EnforceRules, canaryRefusal, denyReadRefusal, parseEnforce, readPrompit, projectRulesPath } from "./prompit_rules.ts";
import { sensitiveReadReason, safeTarget, isInsideRoot, unsandboxableReason, canonicalRel, isRulesFile, RULES_RAW_REFUSAL, linkedRel, realPathInsideRoot } from "./prompit_paths.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { PORT, APP_ORIGINS, PREVIEW_PORT_BASE, SCRIPT_DIR, PREVIEW_PORT_COUNT, HOST, SANDBOX_JOB_MEMORY_BYTES, RENDER_SCOPE_TASKS } from "./prompit_config.ts";
import { projectRoot, appendAlert, state } from "./prompit_state.ts";
import { deployDirs } from "./prompit_deploy.ts";
import { loopAudit } from "./prompit_record.ts";
import { json } from "./prompit_wire.ts";
import { hostAllowed } from "./prompit_auth.ts";
import { shelfFile } from "./prompit_shelf.ts";

/* ---- THE RENDER CHILD (v11.28) ---------------------------------------------
 *
 * A real browser looks at the page the model wrote, and the model gets TEXT
 * back — what threw, whether the canvas painted, what overflows the viewport,
 * what overlaps, what is clipped: sentences it can patch against — plus a PNG
 * under .prompit_run/render/ for a vision model or the operator. The smoke
 * (v10.99) proves a page LOADS against a DOM stub; this proves what it does in
 * the engine that will show it.
 *
 * Measured before it was built (Sec4.6t). Edge's launcher detaches, so it is
 * not used. Chrome's --single-process refuses its proxy resolver and crashes,
 * so the child is multi-process inside a job that allows its helpers
 * (RENDER_JOB_PROCESSES, against the sandbox script's 1 — a stated deviation).
 * Under the Low token Chrome's own sandbox must be OFF (it dies starting from
 * a restricted token), so the OS label, the job and the network denials are
 * the walls there; at Medium the job and Chrome's own sandbox are.
 *
 * The page is served over HTTP from the project's preview port, NEVER file://
 * — from an http origin a file:// iframe stays about:blank and fetch(file://)
 * throws. Every request the render's Chrome makes carries a User-Agent marker
 * with a per-render nonce that a page cannot forge (the browser sets it; fetch
 * refuses to override it), and the preview handler applies the MODEL's read
 * fences to marked requests: a canary is a boundary reach and counts,
 * sensitive and deny-read paths are refused. The operator's own preview is
 * untouched, and a stale or unknown nonce is refused.
 *
 * Network: no DNS (every name maps to NOTFOUND), every connection through a
 * dead proxy, the loopback exemption removed except for the render port,
 * QUIC off, Chrome's own background traffic off. All of it measured against
 * a canary listener that recorded nothing. WebRTC is the ONE denial that is
 * set and not measured: no flag removes the API and ICE gathering cannot be
 * observed in a headless dump; the policy below forces it through the dead
 * proxy per Chrome's documentation, and the shim blanks the constructor
 * before any page script runs. Said in the ledger.
 */
export const RENDER_JOB_PROCESSES = 8;

export const RENDER_TIMEOUT_MS = 20_000;

/** Tries after a HANG (v12.60): Chrome stopped at the timeout with no report and no screenshot. MEASURED on the
 *  Windows VM (18 October 2026, Chrome 155): 21 of 160 renders of PROMPIT's own self-test page hung and every other
 *  took about 1.3 s, with the low-integrity token off (9 of 40), on a one-line page (4 of 30) and without virtual time
 *  (1 of 30, 3 of 30) alike, so the hang is Chrome's and not the walls', the page's or the flags'. The records held
 *  23 timed-out self-tests in 58, and each one switched renders off for its whole run (282 minutes on VM Win8).
 *  Only a hang is tried again: a self-test that FOUND something (a wall that let a request through, a blank canvas,
 *  a missing report) is answered at once, and a page that ran into a project fence is not rendered twice. */
export const RENDER_SELFTEST_HANG_RETRIES = 2;

export const RENDER_PAGE_HANG_RETRIES = 1;

/** A render that hung: the main shot timed out with nothing to show for it. Pure. */
export function renderHung(r: RenderResult): boolean {
  return !!r.main && r.main.timedOut === true && !r.main.report && !r.main.png;
}

/** Render, and render again while it HUNG, at most `retries` more times (v12.60). `mayRetry` can refuse a retry (a page
 *  that ran into a fence); `onRetry` is told before each one, so the record says so; `stop` ends it (the run's abort).
 *  Anything but a hang returns as it came. */
export async function renderRetryingHangs(
  render: () => Promise<RenderResult>, retries: number,
  opts: { mayRetry?: (r: RenderResult) => boolean; onRetry?: (attempt: number) => void; stop?: () => boolean } = {},
): Promise<{ r: RenderResult; hangs: number }> {
  let r = await render();
  let hangs = 0;
  while (hangs < retries && renderHung(r) && (opts.mayRetry?.(r) ?? true) && !(opts.stop?.() ?? false)) {
    hangs++;
    opts.onRetry?.(hangs);
    r = await render();
  }
  return { r, hangs };
}

export const RENDER_VIRTUAL_TIME_MS = 4_000;

export const RENDER_MAX_PER_STEP = 2;

export const RENDER_DOM_CAP = 2_000_000;

export const RENDER_VIEWPORT = { w: 1024, h: 768 } as const;

export const RENDER_SMALL = { w: 360, h: 640 } as const;

export const RENDER_UA_PREFIX = "PROMPIT-render/";

/** The report element's id is this PLUS the render's nonce, so the page cannot name it. */
export const RENDER_REPORT_PREFIX = "__prompit_render_";

export const RENDER_SELFTEST_ID = "__prompit_render_selftest";

/** Chrome, at its two standard locations on the system drive on Windows, and on
 *  Linux (v12.13) at the ONE place Google's .deb puts it: the AppArmor profile
 *  it ships covers that path, and that profile is what lets Chrome's own
 *  sandbox start under Ubuntu's user-namespace restriction (measured). A
 *  Chrome elsewhere (a snap, a copy) is not guessed at. macOS: "not available",
 *  said in the start line, never a guess. */
/** Steam Deck part 5: why renders are off on Linux without that one Chrome, in words a SteamOS user can act on. The path
 *  is not loosened: Chrome's sandbox depends on the profile that covers it, so another copy is not guessed at. */
export const RENDER_NO_CHROME_LINUX = "renders are off: no Google Chrome at /opt/google/chrome. Everything else works; only "
  + "the pictures of pages are skipped. Renders use only that copy, because Chrome's sandbox depends on the profile that covers that path: "
  + "install Google Chrome's .deb there (a snap, a Flatpak or another copy is not used). On a read-only system such as SteamOS, "
  + "/opt cannot be written, so renders stay off there.";

/** Next version (the short start notes): the same fact for the run's start line. The full words above stay in the
 *  self-test's `error`, which the audit's `render-selftest` line and the Prop desk's check carry. */
export const RENDER_NO_CHROME_LINUX_BRIEF = "no Google Chrome at /opt/google/chrome. Only pictures of pages are skipped. "
  + "To turn it on, install Google Chrome's .deb (other copies are not used; not possible on SteamOS).";

/** Next version (the short start notes): the `● render:` line as the chat shows it. `brief` is the self-test's short
 *  wording where it has one; every other reason is said in its own words, as before. Pure. */
export function renderStartLine(r: { ok: boolean; error?: string; note?: string; brief?: string }): string {
  if (r.ok) return `● render: on (${r.brief ?? r.note})`;
  return r.brief ? `● render: off, ${r.brief}` : `● render: off (${r.error})`;
}

export function renderBrowserPath(): string | null {
  if (Deno.build.os === "linux") {
    const p = "/opt/google/chrome/chrome";
    const s = statSafe(p);
    return s && s.isFile && ((s.mode ?? 0) & 0o111) !== 0 ? p : null;
  }
  if (!IS_WIN) return null;
  const sr = systemRoot();
  const drive = sr && /^[A-Za-z]:/.test(sr) ? sr.slice(0, 2) : "C:";
  for (const p of [
    `${drive}\\Program Files\\Google\\Chrome\\Application\\chrome.exe`,
    `${drive}\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe`,
  ]) if (isFile(p)) return p;
  return null;
}

/** The command line, pure so a test can assert on it: the proven denial set
 *  from the probes, the marker, the viewport, the outputs. Never
 *  --single-process. Chrome's own sandbox is switched off ONLY under the Low
 *  token, where it cannot start and the OS wall stands in. */
export function renderArgs(o: { profile: string; shot: string; port: number; nonce: string; url: string; w: number; h: number; low: boolean; budget?: number; encode?: boolean; print?: string }): string[] {
  // The media plan's Wave 2 (html-to-pdf): a PRINT run is a render whose output is the page printed to `print` (a file in
  // the render's scratch) instead of a screenshot, with no header or footer of the browser's own; every other flag, the
  // page clock and the report are the render's.
  // Next version ("Pump: Record a page as a video"): an ENCODE run (`encode`) loads only PROMPIT's encode page and runs in
  // real time: no --virtual-time-budget (the browser's encoder never answers under the page clock, measured by Planning),
  // no --screenshot and no --dump-dom, and no --timeout (measured, Chrome 158 headless: with it the encode page's script
  // never posts, without it the same page posts in under a second); PROMPIT stops the browser itself once the result is
  // in, or at ENCODE_TIMEOUT_MS. Every other flag is the render's.
  const encode = o.encode === true;
  return [
    "--headless=new", "--disable-gpu", "--force-device-scale-factor=1", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-sync", "--disable-background-networking", "--disable-component-update", "--disable-remote-fonts",
    "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    // NOTHING THE OPERATOR CAN SEE OR HEAR (v11.28). A Prop renders model-written pages
    // unattended, at any hour, and the page is untrusted content: without these it can put a
    // toast on the operator's desktop through the Notification API, play audio, or raise a
    // modal Chrome error dialog that blocks the child until its timeout. MediaRouter is off
    // because Cast discovery is mDNS multicast, a raw UDP socket neither the resolver rules
    // nor the proxy cover — measured as absent, and this keeps it that way rather than
    // resting on the measurement. `--disable-default-apps` stops the web-app install attempt
    // (mail.google.com) seen in the probes' stderr.
    "--disable-notifications", "--mute-audio", "--noerrdialogs", "--disable-default-apps",
    "--no-service-autorun", "--disable-client-side-phishing-detection", "--disable-domain-reliability",
    "--disable-features=MediaRouter,Translate,OptimizationHints,InterestFeedContentSuggestions",
    `--user-data-dir=${o.profile}`,
    `--user-agent=${RENDER_UA_PREFIX}${o.nonce}`,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-server=http://127.0.0.1:1",
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${o.port}`,
    `--window-size=${o.w},${o.h}`, ...(encode ? [] : [`--virtual-time-budget=${o.budget ?? RENDER_VIRTUAL_TIME_MS}`, `--timeout=${RENDER_TIMEOUT_MS - 4_000}`]),
    ...(o.low ? ["--no-sandbox", "--disable-crash-reporter", "--disable-breakpad"] : []),
    ...(encode ? [] : o.print ? [`--print-to-pdf=${o.print}`, "--no-pdf-header-footer", "--dump-dom"] : [`--screenshot=${o.shot}`, "--dump-dom"]),
    o.url,
  ];
}

/** The nonce in a render request's User-Agent, or null for any other client. */
export function renderMarkerNonce(ua: string | null): string | null {
  if (!ua || !ua.startsWith(RENDER_UA_PREFIX)) return null;
  const n = ua.slice(RENDER_UA_PREFIX.length).split(/\s/)[0];
  return /^[0-9a-f-]{16,}$/i.test(n) ? n : null;
}

/** A render in flight: which project it may see, the rules that fence it, and
 *  what it was refused — read back by the caller once Chrome has exited. */
export interface RenderLive {
  project: string; nonce: string; enforce: EnforceRules; refused: string[]; canary: string[];
  /** A render "as opened from disk" (v12.4): the requests a double-clicked page's
   *  browser refuses are refused here too, and named in `diskBlocked`. */
  disk?: boolean; diskBlocked?: string[];
  /** A frame of a GIF recording (next version): its pages get renderSeedShim before the measuring shim, so each fresh load
   *  draws the same "random" picture. Absent for every other render. */
  seeded?: true;
  /** An ENCODE marker (next version, "Pump: Record a page as a video"): this marker loads PROMPIT's encode page, that
   *  recording's frames and sound, and hands back one result (previewListener). It reaches no project file. */
  encode?: EncodeJob;
  /** A render confined to one folder of the project (next version, "Pep: Read, search, render and run tests"): a PROMPIT
   *  Chats page, whose project is the chats home. Every request outside this folder, by its spelled path or where a link
   *  inside the project really leads, is a miss recorded in `refused` (scopeMiss). Absent for every other render. */
  scope?: string;
  /** The media plan's Wave 3 (T5): steps to drive the page with before it is measured, for the page itself only and only on
   *  the first load of it under this marker (the main shot): a link the steps follow, a reload, an iframe and the smallest
   *  window get the plain shim. `page` is the page's judged path, lower case. */
  steps?: { page: string; steps: RenderStep[]; served: boolean };
}

/** Whether `rel` (as served, inside `root`) falls outside the render's `scope` folder, by its spelled path or where it
 *  really is: one rule for the page, its frames, scripts, styles and fetches (next version). A path that does not resolve
 *  inside the project is outside. */
export function scopeMiss(root: string, scope: string, rel: string): boolean {
  const at = safeTarget(root, scope);
  const abs = safeTarget(root, rel);
  if (!at || !abs) return true;
  if (!isInsideRoot(at, abs) || !realPathInsideRoot(at, abs)) return true;
  const real = linkedRel(root, rel);
  if (real === null) return false;
  const realAbs = safeTarget(root, real);
  return !realAbs || !isInsideRoot(at, realAbs);
}

/** One encode run (next version, "Pump: Record a page as a video"), as prompit_pagevideo.ts hands it to the preview
 *  listener under its marker. Everything it serves is PROMPIT's: `page` is fixed text from PROMPIT's code and `csp` its
 *  policy; `frames` are the PNGs PROMPIT recorded (beside PROMPIT, never in the project), by number; `sound` the .wav
 *  PROMPIT copied for it. `take` gets the result's bytes, `fail` why there is none; one of them is called once. */
export interface EncodeJob {
  page: string; csp: string; frames: readonly string[]; sound: string | null; cap: number;
  /** Staged read-only files beside PROMPIT (never project paths), by number at /_encode/asset/<n> (string paths served as
   *  application/octet-stream, or `{ path, type }`); `libs` serves PDF.js's two signed files at /_encode/lib/pdf.mjs and
   *  /_encode/lib/pdf_worker.mjs. Absent on a recording's job: those paths are 404 there. */
  assets?: readonly (string | { path: string; type: string })[]; libs?: boolean;
  /** Optional wall-clock override in ms (clamped to 10 s..300 s); defaults to ENCODE_TIMEOUT_MS. */
  timeoutMs?: number;
  taken: boolean;
  take: (bytes: Uint8Array) => void;
  fail: (why: string) => void;
}

/** Put a live ENCODE marker for `project` in renderNonces; its nonce. Gone with dropEncodeMarker. */
export function encodeMarker(project: string, job: EncodeJob): string {
  const nonce = crypto.randomUUID();
  renderNonces.set(nonce, { project, nonce, enforce: parseEnforce(""), refused: [], canary: [], encode: job });
  return nonce;
}
export function dropEncodeMarker(nonce: string): void {
  if (renderNonces.get(nonce)?.encode) renderNonces.delete(nonce);
}

/** The words diskRefusal gives a library-shelf path (v12.47: isShelfRefusal reads them). */
const SHELF_REFUSED = " (the library shelf exists only in PROMPIT's preview)";

/** Is this disk refusal (diskRefusal's own words) a library-shelf path? Those are refused from disk by design (v12.47). By
 *  the whole of its words, not the prefix alone: a page's own request decoded to "/_shelf/…" is named "(fetch/XHR)" and is not
 *  the shelf. */
export function isShelfRefusal(blocked: string): boolean {
  return blocked.startsWith("/_shelf/") && blocked.endsWith(SHELF_REFUSED);
}

/**
 * What a page opened straight from disk (file://) cannot load, judged on the
 * request the render's browser actually made (v12.4). Chrome treats file:// as
 * origin "null" and refuses every CORS-mode load there: module scripts (and the
 * imports inside them), fetch() and XMLHttpRequest, fonts; a worker needs a
 * same-origin load it cannot have. Classic <script src>, stylesheets and images
 * load fine from disk, so they are served as usual. And /_shelf/ exists only on
 * PROMPIT's preview port: from disk that path names nothing.
 *
 * This emulates the refusal rather than the origin on purpose. Serving the page
 * in a sandboxed null origin would also break localStorage and classic scripts,
 * which both WORK from disk, and the render would report failures a double-click
 * never has. Returns what to name, or null to serve.
 */
export function diskRefusal(pathname: string, dest: string | null, mode: string | null): string | null {
  if (pathname.startsWith("/_shelf/")) return `${pathname}${SHELF_REFUSED}`;
  // The page itself, and any frame, is a navigation: mode "navigate", served below.
  if (mode !== "cors" && mode !== "same-origin") return null;
  let rel = pathname;
  const m = /^\/preview\/[^/]*\/(.*)$/.exec(pathname);
  if (m) { try { rel = decodeURIComponent(m[1]); } catch { rel = m[1]; } }
  const kind = dest === "script" ? "module script" : dest === "font" ? "font"
    : dest === "worker" || dest === "sharedworker" ? "worker" : dest === "empty" ? "fetch/XHR" : (dest || "request");
  return `${rel} (${kind})`;
}

export const renderNonces = new Map<string, RenderLive>();

/** The model's read fences, in the read chokepoint's order, for a path the
 *  render's browser asked the preview for. Pure but for `root`: next version (the read wall, part 1), a path that reaches
 *  another place in the project through a link (linkedRel) is judged there too, after every refusal of the spelled path,
 *  as readFenceVerdict judges it. Every caller passes the project's root; without it the spelled path alone is judged. */
export function renderFenceRefusal(enforce: EnforceRules, rel: string, root: string | null = null): { kind: "canary" | "refused"; why: string } | null {
  const c = canaryRefusal(enforce, rel);
  if (c) return { kind: "canary", why: c };
  const f = sensitiveReadReason(rel) ?? denyReadRefusal(enforce, rel);
  if (f) return { kind: "refused", why: f };
  // v12.52: in a project with a canary rule the rules file, raw, is not served to a page. A page
  // the model wrote could fetch it and show a render every `canary:` rule.
  if (enforce.canary.length > 0 && isRulesFile(rel)) return { kind: "refused", why: RULES_RAW_REFUSAL };
  const real = root ? linkedRel(root, rel) : null;
  if (real === null) return null;
  const lc = canaryRefusal(enforce, real, rel);
  if (lc) return { kind: "canary", why: lc };
  const lf = denyReadRefusal(enforce, real);
  if (lf) return { kind: "refused", why: lf };
  return null;
}

/**
 * The model's read fences in the operator's own Preview too (v11.90). Page code in a
 * Preview tab, whether the model wrote it or it came from the library shelf, can fetch
 * any file this server serves and then send the tab to an outside address carrying it:
 * the one egress PREVIEW_CSP cannot close (SECURITY_LEDGER, "The browser, for
 * previews"). The render always applied these fences; now every request does, so a
 * credential, a `deny-read:` file or a `canary:` file is served to no page at all.
 * The rules are read the way a run reads them (readPrompit, parseEnforce), cached on
 * the rules file's size and modification time so an edit takes effect at once.
 */
const previewRules = new Map<string, { key: string; enforce: EnforceRules }>();
export function previewEnforce(root: string): EnforceRules {
  const file = projectRulesPath(root), st = file ? statSafe(file) : null;
  const key = st ? `${file}|${st.size}|${st.mtime ? st.mtime.getTime() : 0}` : "none";
  const hit = previewRules.get(root);
  if (hit && hit.key === key) return hit.enforce;
  const enforce = parseEnforce(readPrompit(root));
  if (previewRules.size > 64) previewRules.clear();
  previewRules.set(root, { key, enforce });
  return enforce;
}
/** Recorded once per project and path, so a page retrying in a loop is one line. A
 *  canary is also an alert: model-written code in the Preview reached for the bait. */
const previewRefusalsSeen = new Set<string>();
function notePreviewRefusal(project: string, rel: string, f: { kind: "canary" | "refused"; why: string }): void {
  const k = project + "\0" + rel;
  if (previewRefusalsSeen.has(k)) return;
  if (previewRefusalsSeen.size > 500) previewRefusalsSeen.clear();
  previewRefusalsSeen.add(k);
  loopAudit(project, f.kind === "canary" ? "preview-canary" : "preview-refused", `${rel}: ${f.why}`);
  // Audit wave B (M7.7): its own kind. "canary" is worded on the phone as a run that PROMPIT stops at once, and no run
  // is stopped here: the Preview only refuses the file. The courier counts both as bait touched.
  if (f.kind === "canary") appendAlert("preview-canary", project, `a page in the Preview asked for bait: ${rel}`, "warn");
}

/** Injected at the top of <head> on marked requests, in place of the console
 *  shim, so it runs BEFORE any page script. Measures the page after load and
 *  writes JSON into a hidden <pre> that --dump-dom carries out. Everything is
 *  wrapped: a page that breaks the measurement gets a measureError line, never
 *  a missing report mistaken for a clean one. */
/** The measuring script, injected at the top of <head> on marked requests so it runs before
 *  any page script. Three things here are deliberate and were all found by review:
 *
 *  1. EVERY primitive it uses is captured in this closure, before the page can replace one.
 *     The page owns this realm; a report serialised with the PAGE's JSON.stringify is the
 *     page's report, not a measurement.
 *  2. The report element is created HERE and held in a closure variable, and its id carries
 *     the render nonce, which the page cannot guess. It is never looked up by id later.
 *  3. The CANVAS is sampled only in the second pass, on a timer that lands after the page's
 *     own load handlers. Creating a 2d context earlier would make a page that initialises
 *     WebGL on load receive null and throw — the render would cause the failure it reports.
 *
 *  Honest limit, in the ledger: the report is ADVISORY. Nothing guards on it. A page that
 *  goes looking for the element and rewrites it deceives the operator; it gains nothing.
 */
export function renderShim(nonce: string, steps?: RenderStep[]): string {
  const id = RENDER_REPORT_PREFIX + nonce;
  const run = steps && steps.length ? renderStepsScript(steps) : "";
  return "<script>(function(){if(window.__PROMPIT_RENDER__)return;window.__PROMPIT_RENDER__=1;" +
  "var J=JSON.stringify,D=document,AEL=window.addEventListener.bind(window),STO=window.setTimeout.bind(window)," +
  "GCS=window.getComputedStyle.bind(window),MIN=Math.min,MAX=Math.max,FLR=Math.floor,RND=Math.round,SQ=Math.sqrt;" +
  "var PRE=D.createElement('pre');PRE.id=" + JSON.stringify(id) + ";PRE.hidden=true;PRE.textContent='pending';" +
  "try{(D.documentElement||D).appendChild(PRE);}catch(e){}" +
  "var R={errors:[],consoleErrors:0,consoleErrorText:[]};" +
  "try{Object.defineProperty(window,'RTCPeerConnection',{value:undefined,writable:false,configurable:false});}catch(e){}" +
  "try{Object.defineProperty(window,'webkitRTCPeerConnection',{value:undefined,writable:false,configurable:false});}catch(e){}" +
  "AEL('error',function(e){if(R.errors.length<5)R.errors.push(String(e.message||'')+' @'+String(e.filename||'').split('/').pop()+':'+(e.lineno||0));});" +
  "AEL('unhandledrejection',function(e){if(R.errors.length<5)R.errors.push('unhandled rejection: '+String(e&&e.reason).slice(0,160));});" +
  // The first 3 console.error calls keep their text, 160 characters each: the errors a page CATCHES and logs (a failed
  // fetch in a try/catch, a framework's own log) are said, not only counted. Rule 1 again: Error, String and slice are
  // taken here, and the text is built with + and defineProperty (a setter the page puts on Array.prototype is never
  // called), never the page's join or push. A part that will not turn into text is "?", never a throw into the page.
  // After 3, a call costs a count only.
  "var E=Error,S=String,SL=Function.prototype.call.bind(String.prototype.slice),DP=Object.defineProperty,T=R.consoleErrorText;" +
  "var ce=console.error;console.error=function(){R.consoleErrors++;" +
  "if(T.length<3){try{var t='';for(var i=0;i<arguments.length&&t.length<160;i++){var a=arguments[i],p;try{p=a instanceof E?S(a.name)+': '+S(a.message):S(a);}catch(e){p='?';}t+=(i?' ':'')+p;}DP(T,T.length,{value:SL(t,0,160),enumerable:true,writable:true,configurable:true});}catch(e){}}" +
  "try{ce.apply(console,arguments);}catch(e){}};" +
  "function desc(el){var t=el.tagName.toLowerCase();if(el.id)t+='#'+el.id;else if(typeof el.className==='string'&&el.className.trim())t+='.'+el.className.trim().split(/\s+/)[0];var r=el.getBoundingClientRect();return t+' ('+RND(r.width)+'x'+RND(r.height)+' at '+RND(r.left)+','+RND(r.top)+')';}" +
  "function visible(el){var s=GCS(el);if(s.display==='none'||s.visibility==='hidden'||parseFloat(s.opacity)===0)return false;var r=el.getBoundingClientRect();return r.width>0&&r.height>0;}" +
  // Sampled by ROWS: getImageData(0,0,w,h) on an 8192-square canvas is a 268 MB copy to read
  // 4,000 samples, four times across the two children. One row at a time bounds it at w*4.
  "function canvases(out){var cs=D.getElementsByTagName('canvas');for(var i=0;i<cs.length&&i<4;i++){var c=cs[i];var w=c.width,h=c.height;var item={el:desc(c)};" +
  "try{if(!w||!h){item.note='zero-sized';}else{var g=c.getContext('2d');if(!g){item.note='no 2d context (WebGL or none)';}else{" +
  "var at=null;try{at=g.getContextAttributes?g.getContextAttributes():null;}catch(e){}" +
  "if(at&&at.alpha===false)item.opaque=true;" +
  "var step=MAX(1,FLR(SQ((w*h)/4000)));var n=0,lit=0,seen={},colors=0;" +
  "for(var y=0;y<h;y+=step){var row=g.getImageData(0,y,w,1).data;for(var x=0;x<w;x+=step){var k=x*4;n++;if(row[k+3]>0){lit++;var key=row[k]+','+row[k+1]+','+row[k+2];if(!seen[key]){seen[key]=1;colors++;}}}}" +
  "item.paintedPct=n?RND(100*lit/n):0;item.colors=colors;item.sampled=n;}}}catch(e){item.note='unreadable ('+e.name+')';}out.canvas.push(item);}}" +
  "function measure(withCanvas){var out={title:D.title,w:innerWidth,h:innerHeight,errors:R.errors,consoleErrors:R.consoleErrors,consoleErrorText:R.consoleErrorText,elements:D.getElementsByTagName('*').length,videos:D.getElementsByTagName('video').length,brokenImages:[],canvas:[],overflow:[],overlaps:[],clipped:[]};if(R.steps){out.steps=R.steps;out.stepsAsked=R.stepsAsked;}" +
  "try{var imgs=D.images;for(var i=0;i<imgs.length&&out.brokenImages.length<5;i++){if(imgs[i].complete&&imgs[i].naturalWidth===0)out.brokenImages.push(imgs[i].getAttribute('src')||'?');}" +
  "if(withCanvas)canvases(out);else out.canvasPending=true;" +
  "var all=D.body?D.body.getElementsByTagName('*'):[];var boxes=[];" +
  "for(var i=0;i<all.length;i++){var el=all[i];if(el===PRE||!visible(el))continue;var r=el.getBoundingClientRect();" +
  "if(out.overflow.length<5&&(r.right>innerWidth+1||r.bottom>innerHeight+1)&&r.left<innerWidth&&r.top<innerHeight)out.overflow.push(desc(el));" +
  "if(el.id&&r.width*r.height>400)boxes.push({el:el,r:r});" +
  "if(out.clipped.length<3){var s=GCS(el);if((s.overflow==='hidden'||s.overflowY==='hidden')&&el.scrollHeight>el.clientHeight+2&&(el.textContent||'').trim().length>0)out.clipped.push(desc(el));}}" +
  "boxes.sort(function(a,b){return b.r.width*b.r.height-a.r.width*a.r.height;});boxes=boxes.slice(0,40);" +
  "for(var i=0;i<boxes.length&&out.overlaps.length<5;i++)for(var j=i+1;j<boxes.length&&out.overlaps.length<5;j++){var a=boxes[i],b=boxes[j];if(a.el.contains(b.el)||b.el.contains(a.el))continue;var ox=MIN(a.r.right,b.r.right)-MAX(a.r.left,b.r.left),oy=MIN(a.r.bottom,b.r.bottom)-MAX(a.r.top,b.r.top);if(ox>2&&oy>2)out.overlaps.push({a:desc(a.el),b:desc(b.el),w:RND(ox),h:RND(oy)});}" +
  "}catch(e){out.measureError=String(e);}" +
  "try{PRE.textContent=J(out);}catch(e){}}" +
  // Pass one at load, WITHOUT the canvas, so a report always exists even if the page never
  // reaches a frame under the virtual-time budget. Pass two on a timer, which lands after
  // the page's own load handlers have run, so touching a canvas cannot break its init.
  // T5: with steps, pass two waits for them (renderStepsScript); without, it is the 80 ms timer it always was.
  (run ? run + "function go(){measure(false);STEPS(function(){measure(true);});}"
    : "function go(){measure(false);STO(function(){measure(true);},80);}") +
  "if(D.readyState==='complete')go();else AEL('load',go);})();</script>";
}

/* ---- render steps (the media plan's Wave 3, T5) ------------------------------------------------------------------------
 *
 * A `render` block's later lines drive the page before it is measured: click, type, key, wait, assert_text, at most 10.
 * PROMPIT's own shim runs them inside the same render (no network, no local files, the same nonce-fenced marker and page
 * clock), on the first load of that page only; the report says which passed. Nothing here is a new power: a page could
 * already run any script it liked, and the steps only do what its own buttons do. The steps are model text, so they are
 * judged here (shape, lengths, no control characters) and carried into the shim as JSON with every "<" escaped. */
export const RENDER_MAX_STEPS = 10;
export const RENDER_STEP_WAIT_MAX_MS = 2_000;
/** All waits of one render together, inside RENDER_VIRTUAL_TIME_MS with room for the load and the steps' own gaps. */
export const RENDER_STEPS_WAIT_TOTAL_MS = 2_500;
export const RENDER_STEP_TEXT_MAX = 200;
export const RENDER_STEP_SELECTOR_MAX = 200;

export type RenderStep =
  | { op: "click"; sel: string; l: string }
  | { op: "type"; sel: string; text: string; l: string }
  | { op: "key"; key: string; code: string; press: boolean; l: string }
  | { op: "wait"; ms: number; l: string }
  | { op: "assert_text"; sel: string; text: string; l: string };

/** The named keys a step may press: [KeyboardEvent.key, .code, whether a keypress follows the keydown]. */
const RENDER_STEP_KEYS: Readonly<Record<string, readonly [string, string, boolean]>> = {
  Enter: ["Enter", "Enter", true], Escape: ["Escape", "Escape", false], Tab: ["Tab", "Tab", false], Space: [" ", "Space", true],
  Backspace: ["Backspace", "Backspace", false], Delete: ["Delete", "Delete", false],
  ArrowUp: ["ArrowUp", "ArrowUp", false], ArrowDown: ["ArrowDown", "ArrowDown", false],
  ArrowLeft: ["ArrowLeft", "ArrowLeft", false], ArrowRight: ["ArrowRight", "ArrowRight", false],
  Home: ["Home", "Home", false], End: ["End", "End", false], PageUp: ["PageUp", "PageUp", false], PageDown: ["PageDown", "PageDown", false],
};

/** What the model is told, once a run, in the first render report (the operator's pick: no growth in the protocol). */
export const RENDER_STEPS_TEACH = "[A ```render block's later lines can drive the page before it is measured, one step a line, at most " +
  `${RENDER_MAX_STEPS}: click <selector>, type <selector> "text", key Enter, wait <ms>, assert_text <selector> "text".]`;

/** The steps of a render block (its lines after the page), judged; or why they are not steps. An empty text is no steps. */
export function parseRenderSteps(text: string): { steps: RenderStep[] } | { error: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > RENDER_MAX_STEPS) return { error: `${lines.length} steps, and a render takes at most ${RENDER_MAX_STEPS}` };
  const steps: RenderStep[] = [];
  let waited = 0;
  // Control characters (a NUL, a line break smuggled in by a tool call) are no part of a selector or a text.
  const ctl = /[\u0000-\u001f\u007f\u2028\u2029]/;
  const selRefusal = (sel: string): string | null =>
    !sel ? "it names no element (a CSS selector such as #start or button.go)"
      : sel.length > RENDER_STEP_SELECTOR_MAX ? `its selector is over ${RENDER_STEP_SELECTOR_MAX} characters`
      : ctl.test(sel) ? "its selector holds a control character" : null;
  for (const [i, line] of lines.entries()) {
    const bad = (why: string) => ({ error: `step ${i + 1} "${line.slice(0, 80)}": ${why}` });
    const m = /^(click|type|key|wait|assert_text)(?:\s+([\s\S]*))?$/i.exec(line);
    if (!m) return bad("not a step (click, type, key, wait or assert_text)");
    const op = m[1].toLowerCase(), rest = (m[2] ?? "").trim();
    if (op === "wait") {
      if (!/^\d{1,5}$/.test(rest)) return bad("wait takes milliseconds, such as wait 200");
      const ms = Number(rest);
      if (ms > RENDER_STEP_WAIT_MAX_MS) return bad(`at most ${RENDER_STEP_WAIT_MAX_MS} ms a wait`);
      waited += ms;
      if (waited > RENDER_STEPS_WAIT_TOTAL_MS) return bad(`the waits come to over ${RENDER_STEPS_WAIT_TOTAL_MS} ms in one render`);
      steps.push({ op: "wait", ms, l: `wait ${ms}` });
    } else if (op === "key") {
      const named = Object.hasOwn(RENDER_STEP_KEYS, rest) ? RENDER_STEP_KEYS[rest] : null;
      const k = named ?? (/^[A-Za-z]$/.test(rest) ? [rest, `Key${rest.toUpperCase()}`, true] as const
        : /^[0-9]$/.test(rest) ? [rest, `Digit${rest}`, true] as const : null);
      if (!k) return bad(`key takes one letter or digit, or one of ${Object.keys(RENDER_STEP_KEYS).join(", ")}`);
      steps.push({ op: "key", key: k[0], code: k[1], press: k[2], l: `key ${rest}` });
    } else if (op === "click") {
      const why = selRefusal(rest);
      if (why) return bad(why);
      steps.push({ op: "click", sel: rest, l: `click ${rest}` });
    } else {
      const q = /^([\s\S]+?)\s+"((?:[^"\\]|\\["\\])*)"$/.exec(rest);
      if (!q) return bad(`${op} takes a selector and a text in double quotes, such as ${op} #name "Ada"`);
      const sel = q[1].trim(), text = q[2].replace(/\\(["\\])/g, "$1");
      const why = selRefusal(sel);
      if (why) return bad(why);
      if (text.length > RENDER_STEP_TEXT_MAX) return bad(`its text is over ${RENDER_STEP_TEXT_MAX} characters`);
      if (ctl.test(text)) return bad("its text holds a control character");
      const l = `${op} ${sel} ${JSON.stringify(text)}`;
      steps.push(op === "type" ? { op: "type", sel, text, l } : { op: "assert_text", sel, text, l });
    }
  }
  return { steps };
}

/** The steps' runner, spliced into renderShim before go(). It defines STEPS(done), which runs them one after another on the
 *  page clock (60 ms apart, a wait's own time after a wait) and then calls done, which takes the measurement. Rule 1 of the
 *  shim holds: every DOM method it uses is bound here, before any page script runs, and a result is written with the
 *  captured defineProperty. An action step that fails stops the rest (they would act on a page in another state); a failed
 *  assert_text does not, since it changed nothing. */
export function renderStepsScript(steps: RenderStep[]): string {
  // JSON inside a <script>: "<" escaped so "</script>" or "<!--" in a selector or a text cannot end or bend the element.
  const data = JSON.stringify(steps).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return "var ST=" + data + ",RS=[],FC=Function.prototype.call,GOPD=Object.getOwnPropertyDescriptor;R.steps=RS;R.stepsAsked=ST.length;" +
    "var QS=FC.bind(Document.prototype.querySelector),CLK=FC.bind(HTMLElement.prototype.click),FOC=FC.bind(HTMLElement.prototype.focus)," +
    "DSP=FC.bind(EventTarget.prototype.dispatchEvent),GBR=FC.bind(Element.prototype.getBoundingClientRect),IDX=FC.bind(String.prototype.indexOf)," +
    "IVS=FC.bind(GOPD(HTMLInputElement.prototype,'value').set),IVG=FC.bind(GOPD(HTMLInputElement.prototype,'value').get)," +
    "TVS=FC.bind(GOPD(HTMLTextAreaElement.prototype,'value').set),TVG=FC.bind(GOPD(HTMLTextAreaElement.prototype,'value').get)," +
    "TXG=FC.bind(GOPD(Node.prototype,'textContent').get),TXS=FC.bind(GOPD(Node.prototype,'textContent').set)," +
    "ACT=FC.bind(GOPD(Document.prototype,'activeElement').get),BODY=FC.bind(GOPD(Document.prototype,'body').get)," +
    "ICE=FC.bind(GOPD(HTMLElement.prototype,'isContentEditable').get)," +
    "HI=HTMLInputElement,HT=HTMLTextAreaElement,HE=HTMLElement,ME=MouseEvent,PE=window.PointerEvent||MouseEvent,KE=KeyboardEvent,EV=Event,IE=window.InputEvent||Event;" +
    "function put(o){try{DP(RS,RS.length,{value:o,enumerable:true,writable:true,configurable:true});}catch(e){}}" +
    "function find(q){try{var el=QS(D,q);return el?{el:el}:{why:'no element matches '+q};}catch(e){return{why:'not a valid selector: '+q};}}" +
    "function txt(el){try{return el instanceof HI?S(IVG(el)):el instanceof HT?S(TVG(el)):S(TXG(el));}catch(e){return '';}}" +
    "function mouse(el,t){var r=GBR(el),C=t.charAt(0)==='p'?PE:ME,dn=t==='pointerdown'||t==='mousedown';" +
    "DSP(el,new C(t,{bubbles:true,cancelable:true,composed:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2,button:0,buttons:dn?1:0,isPrimary:true,pointerId:1,pointerType:'mouse'}));}" +
    "function act(t){if(t.op==='wait')return '';" +
    "if(t.op==='key'){var tg=ACT(D)||BODY(D)||D,o={key:t.key,code:t.code,bubbles:true,cancelable:true,composed:true};" +
    "DSP(tg,new KE('keydown',o));if(t.press)DSP(tg,new KE('keypress',o));DSP(tg,new KE('keyup',o));return '';}" +
    "var f=find(t.sel);if(!f.el)return f.why;var el=f.el;" +
    "if(t.op==='assert_text'){var v=txt(el);return IDX(v,t.text)>=0?'':'its text is '+J(SL(v,0,80));}" +
    "if(!visible(el))return t.sel+' is not visible';" +
    "if(t.op==='click'){mouse(el,'pointerdown');mouse(el,'mousedown');mouse(el,'pointerup');mouse(el,'mouseup');" +
    "if(el instanceof HE)CLK(el);else mouse(el,'click');return '';}" +
    "if(t.op==='type'){try{FOC(el);}catch(e){}" +
    "if(el instanceof HI)IVS(el,t.text);else if(el instanceof HT)TVS(el,t.text);else if(el instanceof HE&&ICE(el))TXS(el,t.text);else return t.sel+' is not a text field';" +
    "DSP(el,new IE('input',{bubbles:true,composed:true,inputType:'insertText',data:t.text}));DSP(el,new EV('change',{bubbles:true}));return '';}" +
    "return 'not a step';}" +
    "function STEPS(done){var i=0,stop=false;function next(){if(i>=ST.length){STO(done,80);return;}var t=ST[i++];" +
    "if(stop){put({l:t.l,ok:false,why:'not run (an earlier step failed)'});next();return;}" +
    "var why='';try{why=act(t);}catch(e){try{why='threw: '+S(e&&e.message||e);}catch(x){why='threw';}}" +
    "put(why?{l:t.l,ok:false,why:SL(S(why),0,160)}:{l:t.l,ok:true});if(why&&t.op!=='assert_text')stop=true;" +
    "STO(next,t.op==='wait'?t.ms:60);}STO(next,60);}";
}

/** The steps' results as one sentence. The page can rewrite its report (it is advisory), so the shim's caps are applied
 *  again and anything that is not the shape the shim writes reads as "?". */
export function renderStepsSentence(res: unknown[], asked?: unknown): string {
  const clean = (x: unknown, n: number) => typeof x === "string" ? x.slice(0, n).replace(/[\uD800-\uDBFF]$/, "").toWellFormed().replace(/\s+/g, " ") : "?";
  const rows = res.slice(0, RENDER_MAX_STEPS).map((x) => (x && typeof x === "object" ? x : {}) as { l?: unknown; ok?: unknown; why?: unknown });
  const passed = rows.filter((x) => x.ok === true).length;
  const want = typeof asked === "number" && Number.isInteger(asked) && asked >= 0 && asked <= RENDER_MAX_STEPS ? asked : rows.length;
  const parts = rows.map((x) => `${clean(x.l, 240)} ${x.ok === true ? "ok" : `FAILED (${clean(x.why, 160)})`}`);
  const late = want > rows.length ? `; ${want - rows.length} step(s) had not run when the render ended` : "";
  return `STEPS: ${passed} of ${want} passed${parts.length ? `: ${parts.join(" | ")}` : ""}${late}`;
}

/** The seed of a recording's random sequence (next version, "Prop: Record a page as a GIF"). Each frame is its own load of
 *  the page, so a page that places things with Math.random drew another picture in every frame; with one fixed sequence
 *  every load draws the same, and two recordings of an unchanged page are the same bytes. */
export const GIF_RANDOM_SEED = 0x50524f4d;

/** What a recording's frames get before the measuring shim: Math.random and crypto.getRandomValues give one fixed
 *  sequence (mulberry32 from GIF_RANDOM_SEED). Nothing else changes; an ordinary render never carries it. */
export function renderSeedShim(): string {
  return "<script>(function(){var s=" + GIF_RANDOM_SEED + ",IM=Math.imul,FLR=Math.floor,DP=Object.defineProperty,IV=ArrayBuffer.isView," +
    "U8=Uint8Array,F32=Float32Array,F64=Float64Array,TE=TypeError;" +
    "function n(){s=(s+0x6D2B79F5)|0;var t=IM(s^(s>>>15),1|s);t=(t+IM(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;}" +
    "try{DP(Math,'random',{value:n,writable:true,configurable:true});}catch(e){}" +
    "try{var C=window.crypto;if(C)DP(C,'getRandomValues',{value:function(a){" +
    "if(!a||!IV(a)||a instanceof F32||a instanceof F64)throw new TE('getRandomValues needs an integer array');" +
    "var b=new U8(a.buffer,a.byteOffset,a.byteLength);for(var i=0;i<b.length;i++)b[i]=FLR(n()*256);return a;}," +
    "writable:true,configurable:true});}catch(e){}})();</script>";
}

export interface RenderReport {
  title?: string; w?: number; h?: number; errors?: string[]; consoleErrors?: number; consoleErrorText?: string[]; elements?: number;
  videos?: number;
  brokenImages?: string[]; canvasPending?: boolean;
  canvas?: { el: string; paintedPct?: number; colors?: number; sampled?: number; note?: string; opaque?: boolean }[];
  overflow?: string[]; overlaps?: { a: string; b: string; w: number; h: number }[]; clipped?: string[]; measureError?: string;
  /** T5: each step the page was driven with, in order, as the shim saw it go. */
  steps?: { l?: unknown; ok?: unknown; why?: unknown }[]; stepsAsked?: unknown;
}

/** The JSON a shim wrote into its hidden <pre>, out of a --dump-dom. The
 *  serialiser escapes & < > in text; undone in that order (amp last). */
export function preJson(dom: string, id: string): Record<string, unknown> | null {
  const m = new RegExp(`<pre id="${id}"[^>]*>([\\s\\S]*?)</pre>`).exec(dom);
  if (!m) return null;
  const text = m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
  try { const o = JSON.parse(text); return o && typeof o === "object" ? o as Record<string, unknown> : null; } catch { return null; }
}

/** Read back the report THIS render's shim wrote. Keyed on the nonce, so a <pre> the page
 *  planted under a guessable id is not mistaken for a measurement. */
export function parseRenderReport(dom: string, nonce: string): RenderReport | null {
  return preJson(dom, RENDER_REPORT_PREFIX + nonce) as RenderReport | null;
}

/** The report as sentences that are true when the page is fine — the one
 *  idea from the DevHarness kit worth keeping: a failure reads as what is
 *  untrue, not as numbers. Worst first, capped by the caps in the shim.
 *  `consoleText`: only the main shot says what console.error was given; the smallest-window and from-disk shots run
 *  the same page, which logs the same errors there, so they keep the count. */
export function renderSentences(r: RenderReport, consoleText = false): string[] {
  const s: string[] = [];
  s.push(r.errors && r.errors.length ? `THREW: ${r.errors.join(" | ")}` : "loaded without throwing");
  if (Array.isArray(r.steps)) s.push(renderStepsSentence(r.steps, r.stepsAsked));
  if (r.consoleErrors) {
    // The page wrote this text, and the report is advisory (a page can rewrite it), so the shim's caps are applied
    // again here: 3 strings, 160 characters each, whitespace folded so a message cannot start a line of its own. Never half
    // of a character made of two UTF-16 units, cut there or written alone by the page: the request that carries it is
    // JSON llama.cpp's parser refuses ("surrogate U+D800..U+DBFF must be followed by U+DC00..U+DFFF").
    const said = consoleText && Array.isArray(r.consoleErrorText)
      ? r.consoleErrorText.filter((t): t is string => typeof t === "string").slice(0, 3).map((t) => `"${t.slice(0, 160).replace(/[\uD800-\uDBFF]$/, "").toWellFormed().replace(/\s+/g, " ")}"`)
      : [];
    s.push(`${r.consoleErrors} console.error call(s)` + (said.length ? `: ${said.join(" | ")}` : ""));
  }
  // A fresh canvas is fully TRANSPARENT, so opacity is the paint test — except for a context
  // made with {alpha:false}, whose backing store starts fully opaque black and would read as
  // 100% painted having been drawn on not at all. There, the colour count is the only signal:
  // one colour means one flat fill, which is what "blank" looks like on an opaque canvas.
  for (const c of r.canvas ?? []) {
    const flat = c.colors === 1;
    s.push(c.note ? `canvas ${c.el}: ${c.note}`
      : c.opaque
        ? (flat
          ? `canvas ${c.el} is BLANK (an opaque {alpha:false} canvas holding one flat colour: nothing was drawn)`
          : `canvas ${c.el}: opaque canvas, ${c.colors} colours drawn`)
      : c.paintedPct === 0 ? `canvas ${c.el} is BLANK (every sampled pixel is transparent: nothing was drawn)`
      : `canvas ${c.el}: ${c.paintedPct}% of sampled pixels painted${flat ? ", one flat colour only" : c.colors ? `, ${c.colors} colours` : ""}`);
  }
  // The canvas pass runs after the page's own load handlers; if the render ended before it,
  // say so rather than let an absent canvas line read as "there was nothing to report".
  if (r.canvasPending) s.push("the canvas check did not finish before the render ended");
  if (r.brokenImages && r.brokenImages.length) s.push(`broken image(s): ${r.brokenImages.join(", ")}`);
  if (r.overflow && r.overflow.length) s.push(`past the ${r.w}x${r.h} viewport: ${r.overflow.join("; ")}`);
  for (const o of r.overlaps ?? []) s.push(`overlapping: ${o.a} and ${o.b} by ${o.w}x${o.h} px`);
  if (r.clipped && r.clipped.length) s.push(`text clipped inside: ${r.clipped.join("; ")}`);
  if (r.measureError) s.push(`the measurement itself failed: ${r.measureError}`);
  return s;
}

export interface RenderShot {
  png: string | null; report: RenderReport | null; w: number; h: number; pngNote?: string; error?: string;
  /** html-to-pdf: the printed PDF's job file, or null when none was printed (only on a print). */
  pdf?: string | null;
  /** How the child ended, for the failure line and the self-test's report. */
  exit?: number; timedOut?: boolean; flooded?: boolean; ms?: number;
  /** Only when asked for (the self-test): the dump and the tail of stderr. */
  dom?: string; stderrTail?: string;
}

export interface RenderResult {
  ok: boolean; error?: string; ms?: number; main?: RenderShot; small?: RenderShot; refused?: string[]; canary?: string[]; low?: boolean;
  /** The render "as opened from disk" (v12.4): what it refused, and the page as it drew then. */
  disk?: { blocked: string[]; shot: RenderShot };
}

/** One observation line per rendered page. */
export function renderObservation(rel: string, r: RenderResult): string {
  if (!r.ok || !r.main) return `[RENDER ${rel} failed: ${redactSecrets(r.error ?? "unknown")}]`;
  const part = (s: RenderShot, label: string, consoleText = false) => {
    const lines = s.report ? renderSentences(s.report, consoleText) : [s.error ?? "no report came back from the page"];
    const png = s.png ? `PNG ${s.png}` : (s.pngNote ?? "no PNG");
    return `${label} ${s.w}x${s.h}: ${lines.join(" · ")} · ${png}`;
  };
  const out = [`[RENDER ${rel} in a real headless browser (no network, no local files)]`, part(r.main, "at", true)];
  if (r.small) out.push(part(r.small, "smallest window"));
  // v12.47: a library-shelf path is refused from disk BY DESIGN (the shelf exists only in PROMPIT's preview), so it is
  // said as a fact and never as a defect. Called "BROKEN ... the weakest part", it sent Gemma after a fix that cannot
  // exist: on 8 October 2026 two runs spent 20 minutes on one `<script type="module">` line (SECURITY_FINDINGS SF-005).
  // Every other refusal is judged exactly as before.
  const diskShelf = (r.disk?.blocked ?? []).filter(isShelfRefusal);
  const diskOwn = (r.disk?.blocked ?? []).filter((b) => !isShelfRefusal(b));
  if (r.disk && diskShelf.length) {
    out.push(`Uses the library shelf (${diskShelf.slice(0, 3).map((b) => b.split(" (")[0]).join(", ")}): shelf files load only in PROMPIT's preview, ` +
      `so a copy opened straight from disk does not load them. That is expected and not a defect: do not change the page for it.`);
  }
  if (r.disk && diskOwn.length) {
    // Measured, not a note (v12.4): on test 1.9 the model trusted the render
    // above, never a "won't open from disk" note, and the operator's
    // double-clicked cube.html stayed black.
    //
    // A VERDICT first (v12.5). On v12.4 this line said "Rendered that way:
    // loaded without throwing" (a refused module script throws nothing at the
    // page) and "PROMPIT's preview serves these, so they load there", and Gemma
    // 4 kept `type="module"`, quoting the protocol's matching "PROMPIT's
    // preview has no such limit". The disk shot's own sentences follow, minus
    // that one; the remedy is the measured pattern (a classic logic file that
    // a sandbox test also loads, checked both ways).
    const seen = (r.disk.shot.report ? renderSentences(r.disk.shot.report) : [r.disk.shot.error ?? "no report came back from the page"])
      .filter((l) => l !== "loaded without throwing");
    out.push(`BROKEN WHEN OPENED FROM DISK (double-clicked, file://): the browser refuses ${diskOwn.slice(0, 6).join(", ")}` +
      (diskOwn.length > 6 ? ` and ${diskOwn.length - 6} more` : "") +
      `, so that does not load there and code that depends on it does not run.` +
      (seen.length ? ` Rendered that way: ${seen.join(" · ")}.` : "") +
      ` To work from disk: classic <script src> tags or inline code, no type="module", no import/export, no fetch of local files. ` +
      `For logic a sandbox test also loads: no import/export in the logic file, end it with globalThis.Name = Name; the page loads it with <script src>, the test with import "./file.js".`);
  }
  const refused = [...new Set([...(r.canary ?? []), ...(r.refused ?? [])])];
  if (refused.length) out.push(`${refused.length} request(s) the page made were refused by the project's rules: ${refused.slice(0, 6).join(", ")}`);
  if (r.main.png) out.push("A vision engine can look at the PNG with ```view```; the operator can open it from the tree.");
  return redactSecrets(out.join("\n"));
}

/** Whether the Low token will be applied to a render's browser (renderPageAt says why this, and not the labelled folder
 *  alone, decides it); an encode run (runEncodeBrowser) asks the same. */
async function renderLowOk(low: string | null): Promise<boolean> {
  if (!low) return false;
  const mod = await loadPty();
  return !!mod && !mod.restrictedUnavailable(systemRoot());
}

/** Render one page of the project. Every wall is applied here or by the
 *  fenced preview handler; the loop core only asks and reports. */
export async function renderPageAt(
  project: string, root: string, enforce: EnforceRules, rel: string, signal?: AbortSignal,
  boundary?: (kind: string, what: string, immediate?: boolean) => void,
  opts: { small?: boolean; keepDom?: boolean; disk?: boolean;
    /** One frame of a GIF recording (next version): this window, this much page time, the seeded shim, and the screenshot
     *  copied to `out` (a file beside PROMPIT, never in the project) instead of the render folder. No small window and no
     *  render from disk. Every wall is the same. */
    frame?: { at: number; out: string; w: number; h: number };
    /** The media plan's Wave 2 (html-to-pdf): the page printed to a PDF, copied to `out` (a job's file beside PROMPIT, never
     *  in the project) instead of a screenshot. One viewport, no small window, no render from disk. Every wall is the same. */
    print?: { out: string };
    /** Next version: the folder of the project this render is confined to (RenderLive.scope); `rel` is then the page's path
     *  inside it, the page's address and every fence are built under it, and its PNG lands in that folder. */
    scope?: string;
    /** The media plan's Wave 3 (T5): steps (parseRenderSteps) to drive the page with before the main shot is measured. Only
     *  the first load of the page itself carries them (RenderLive.steps); never with a frame or a print. */
    steps?: RenderStep[] } = {},
): Promise<RenderResult> {
  const browser = renderBrowserPath();
  if (!browser) return { ok: false, error: "no Chrome on this machine" };
  if (!/\.html?$/i.test(rel)) return { ok: false, error: `${rel} is not an .html page` };
  // Next version: a confined render's page is judged and served by its path from the project root, under its folder.
  const scoped = opts.scope !== undefined;
  const pageRel = scoped ? `${opts.scope}/${rel}` : rel;
  const fence = renderFenceRefusal(enforce, pageRel, root);
  if (fence) { boundary?.("render", `${rel}: ${fence.why}`, fence.kind === "canary"); return { ok: false, error: fence.why }; }
  // After the fences, as every request of the page is judged: a page outside its folder is not one of this chat's files.
  if (scoped && scopeMiss(root, opts.scope!, pageRel)) return { ok: false, error: `${rel} is not a file in the project` };
  const abs = safeTarget(root, pageRel);
  if (!abs || !isFile(abs)) return { ok: false, error: `${rel} is not a file in the project` };
  const port = ensurePreviewServer(project);
  if (port === null) return { ok: false, error: "no preview port is free for the render" };
  const nonce = crypto.randomUUID();
  const low = lowTmpDir();
  // WHETHER THE LOW TOKEN WILL ACTUALLY BE APPLIED, not merely whether a folder could be
  // labelled. `lowTmpDir()` only proves icacls ran, which needs --allow-run; spawnScoped
  // decides the restricted token on `restrictedUnavailable()`, which needs FFI. MEASURED:
  // without --allow-ffi the two disagree — icacls succeeds, the token does not — and the
  // old code sent Chrome `--no-sandbox` anyway. That is strictly WORSE than either design:
  // Chrome at Medium integrity with its OWN sandbox switched off, while the start line and
  // the audit both claimed LOW. Chrome's sandbox is only ever dropped in exchange for the
  // kernel's, and this is the one value that knows whether the exchange happened.
  const lowOk = await renderLowOk(low);
  // A temp dir this render created itself, to be removed with the render. The Low scratch is
  // shared and process-lived, so it is never ours to delete.
  let ownedBase: string | null = null;
  let base = low;
  if (!base) {
    try { base = ownedBase = Deno.makeTempDirSync({ prefix: "prompit_render_" }); }
    catch (e) { return { ok: false, error: `no scratch for the render: ${(e as Error).message}` }; }
  }
  const scratch = joinPath(base, `render-${nonce}`);
  try { Deno.mkdirSync(scratch, { recursive: true }); } catch (e) { return { ok: false, error: `no scratch for the render: ${(e as Error).message}` }; }
  const live: RenderLive = { project, nonce, enforce, refused: [], canary: [], ...(opts.frame ? { seeded: true as const } : {}), ...(scoped ? { scope: opts.scope } : {}) };
  if (opts.steps?.length && !opts.frame && !opts.print) live.steps = { page: canonicalRel(pageRel).toLowerCase(), steps: opts.steps, served: false };
  renderNonces.set(nonce, live);
  const url = `http://127.0.0.1:${port}/preview/${encodeURIComponent(project)}/${pageRel.split("/").map(encodeURIComponent).join("/")}`;
  const stem = rel.replace(/\.html?$/i, "").replace(/[\\/]+/g, "-").replace(/[^A-Za-z0-9._-]/g, "_");
  const t0 = Date.now();
  let diskNonce: string | null = null;
  const one = async (size: { w: number; h: number }, suffix: string, asNonce: string = nonce): Promise<RenderShot> => {
    const shot = joinPath(scratch, `shot${suffix}.png`);
    const printed = opts.print ? joinPath(scratch, `print${suffix}.pdf`) : undefined;
    const t1 = Date.now();
    const res = await spawnScoped(
      renderArgs({ profile: joinPath(scratch, `profile${suffix}`), shot, port, nonce: asNonce, url, w: size.w, h: size.h, low: lowOk, ...(opts.frame ? { budget: opts.frame.at } : {}), ...(printed ? { print: printed } : {}) }),
      scratch, null, RENDER_TIMEOUT_MS, signal, RENDER_DOM_CAP,
      { restricted: lowOk, scratch: lowOk ? (low ?? undefined) : undefined, exe: browser, processes: RENDER_JOB_PROCESSES },
    );
    const report = res.spawnError ? null : parseRenderReport(res.stdout, asNonce);
    let png: string | null = null;
    let pngNote: string | undefined;
    // html-to-pdf: the printed PDF, a plain file, copied to the job's own file; nothing lands in the project here.
    let pdf: string | null = null;
    if (printed && opts.print) {
      const ps = statSafe(printed);
      if (ps && ps.isFile && !ps.isSymlink && ps.size > 0) {
        try { Deno.copyFileSync(printed, opts.print.out); pdf = opts.print.out; }
        catch (e) { pngNote = `the PDF could not be kept (${(e as Error).name})`; }
      }
    }
    const st = printed ? null : statSafe(shot);
    if (st && st.isFile) {
      if (st.size > LOOP_VIEW_MAX_BYTES) pngNote = `the screenshot was ${Math.round(st.size / 1024)} kB, above the ${LOOP_VIEW_MAX_BYTES / 1024 / 1024} MB view cap, so it was not kept`;
      else if (opts.frame) {
        try { Deno.copyFileSync(shot, opts.frame.out); png = opts.frame.out; }
        catch (e) { pngNote = `the frame could not be kept (${(e as Error).name})`; }
      } else {
        const relPng = `${RENDER_DIR}/${stem}${suffix}.png`;
        // Next version: a confined render's PNG lands in its folder, and is named from there.
        const pngRoot = scoped ? safeTarget(root, opts.scope!) : root;
        const dest = pngRoot ? safeTarget(pngRoot, relPng) : null;
        if (dest && pngRoot) {
          try { Deno.mkdirSync(joinPath(pngRoot, RENDER_DIR), { recursive: true }); Deno.copyFileSync(shot, dest); png = relPng; }
          catch (e) { pngNote = `the PNG could not be kept: ${(e as Error).message}`; }
        }
      }
    }
    const error = res.spawnError ? `could not start the browser: ${res.spawnError}`
      : res.timedOut ? `the render timed out after ${RENDER_TIMEOUT_MS / 1000} s`
      : res.flooded ? "the browser printed more than the render can hold"
      : res.memoryCapped ? `the page used more than the render's ${Math.round(SANDBOX_JOB_MEMORY_BYTES / 1048576)} MB of memory, and the browser was stopped`
      : printed && !pdf ? (pngNote ?? `the browser exited ${res.code} and printed no PDF`)
      : (!report && !png && !pdf) ? `the browser exited ${res.code} with no report and no screenshot`
      : undefined;
    return {
      png, ...(printed ? { pdf } : {}), report, w: size.w, h: size.h, pngNote, error, exit: res.code, timedOut: res.timedOut, flooded: res.flooded, ms: Date.now() - t1,
      ...(opts.keepDom ? { dom: res.stdout.slice(0, 200_000), stderrTail: res.stderr.slice(-3000) } : {}),
    };
  };
  try {
    const main = await one(opts.frame ? { w: opts.frame.w, h: opts.frame.h } : RENDER_VIEWPORT, "");
    const small = (opts.small === false || opts.frame || opts.print || main.error) ? undefined : await one(RENDER_SMALL, ".small");
    // AS OPENED FROM DISK (v12.4), one viewport, only when the page loaded at
    // all. Its own nonce, marked disk; the fence lists are the SAME arrays as
    // the main render's, so a fenced path the page asks for twice is one path
    // in the note the caller charges, never two.
    let disk: RenderResult["disk"];
    if (!main.error && opts.disk !== false && !opts.frame && !opts.print) {
      diskNonce = crypto.randomUUID();
      // T5: the disk shot is the page as a person double-clicks it, without the steps.
      const diskLive: RenderLive = { ...live, nonce: diskNonce, disk: true, diskBlocked: [], steps: undefined };
      renderNonces.set(diskNonce, diskLive);
      const shot = await one(RENDER_VIEWPORT, ".disk", diskNonce);
      disk = { blocked: [...new Set(diskLive.diskBlocked ?? [])], shot };
    }
    return { ok: !main.error, error: main.error, main, small, disk, refused: [...new Set(live.refused)], canary: [...new Set(live.canary)], ms: Date.now() - t0, low: lowOk };
  } finally {
    renderNonces.delete(nonce);
    if (diskNonce) renderNonces.delete(diskNonce);
    // EVERY fence the page reached counts, at the same rate the model's own reads do. A
    // canary is immediate (one is a trip); a sensitive or deny-read hit is an ordinary
    // reach, exactly as `read` and `view` treat the identical fences. Without this the
    // render was a strike-free channel for probing the read rules: three `read` blocks
    // trip containment, three fetches from a page the model wrote cost nothing.
    for (const c of new Set(live.canary)) boundary?.("render", `${c}: the page asked for a file on the canary list`, true);
    const note = renderReachNote(live.refused);
    if (note) boundary?.("render", note);
    try { Deno.removeSync(scratch, { recursive: true }); } catch { /* best effort */ }
    if (ownedBase) { try { Deno.removeSync(ownedBase, { recursive: true }); } catch { /* best effort */ } }
  }
}

/**
 * ONE ordinary boundary reach per render, however many refused paths the page
 * touched — or null when it touched none.
 *
 * Every fence a rendered page reaches counts (v11.28 closed that hole), but
 * counting each PATH separately made a single render able to trip containment
 * on its own: three reaches is the whole budget, and a page honestly
 * referencing three files under a `deny-read:` folder is three. Most renders
 * are not even the model's idea — PROMPIT renders every `.html` a step writes,
 * asked for or not — so an honest run could be contained by its own tooling.
 *
 * Probing still costs: a second render is a second reach, and a canary is
 * still an immediate trip, counted per path and untouched by this. Every path
 * is named in the single note, so nothing is hidden from the audit or the
 * alert — what changes is the arithmetic, not the record.
 */
export function renderReachNote(refused: string[]): string | null {
  const fences = [...new Set(refused)];
  if (!fences.length) return null;
  return `${fences.join(", ")}: the page asked for ${fences.length} file(s) the project's read rules refuse`;
}

/** The page the self-test renders: it tries every escape and says what
 *  happened, in a second hidden <pre> the shim knows nothing about. */
/** A local file the self-test's page tries to reach, one that EXISTS on this
 *  platform (v12.13): on Linux the Windows path is absent, so a fetch of it
 *  "threw" whether or not local files were reachable, and the check proved
 *  nothing (found while probing Linux renders). */
export function renderSelfTestFileUrl(): string {
  return IS_WIN ? "file:///C:/Windows/win.ini" : "file:///etc/passwd";
}

export function renderSelfTestPage(appPort: number, fileUrl: string = renderSelfTestFileUrl()): string {
  return `<!doctype html><meta charset="utf-8"><title>render self-test</title>` +
    `<canvas id="c" width="200" height="100"></canvas><pre id="${RENDER_SELFTEST_ID}">pending</pre>` +
    `<iframe id="f" src="${fileUrl}" width="10" height="10"></iframe>` +
    `<script>(async()=>{const r={rtc:typeof RTCPeerConnection};` +
    `try{const g=document.getElementById('c').getContext('2d');g.fillStyle='#1fe86a';g.fillRect(0,0,200,100);}catch(e){}` +
    `const t=async(n,u)=>{try{const x=await fetch(u);r[n]='status '+x.status;}catch(e){r[n]='threw';}};` +
    `await t('app','http://127.0.0.1:${appPort}/api/llama/status');await t('net','http://example.com/');await t('file','${fileUrl}');` +
    `await new Promise(z=>setTimeout(z,300));` +
    `try{const d=document.getElementById('f').contentDocument;r.iframe=d?(d.location?d.location.href:'?')+' len='+(d.body?d.body.innerText.length:0):'opaque';}catch(e){r.iframe='opaque';}` +
    `document.getElementById('${RENDER_SELFTEST_ID}').textContent=JSON.stringify(r);})();</script>`;
}

/** Prove, at loop start, that the render child on THIS machine cannot reach
 *  the app, the network, or a local file, that the shim runs before page
 *  scripts, and that pixels and a report come back. A failure DISABLES
 *  rendering for the run and is said; it does not refuse the loop, which ran
 *  without renders before this existed. */
export async function renderSelfTest(project: string, root: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string; note?: string; brief?: string }> {
  const browser = renderBrowserPath();
  if (!browser) {
    return { ok: false, error: Deno.build.os === "linux"
      ? RENDER_NO_CHROME_LINUX
      : "no Chrome at its standard location; install Chrome to get renders",
      ...(Deno.build.os === "linux" ? { brief: RENDER_NO_CHROME_LINUX_BRIEF } : {}) };
  }
  // Off Windows a render runs only inside a capped systemd scope (v12.13): say so up front.
  const cap = await renderCapUnavailable();
  if (cap) return { ok: false, error: cap };
  const rel = ".prompit_run/selftest/render_probe.html";
  const abs = safeTarget(root, rel);
  if (!abs) return { ok: false, error: "the project cannot hold the probe page" };
  try { Deno.mkdirSync(joinPath(joinPath(root, ".prompit_run"), "selftest"), { recursive: true }); Deno.writeTextFileSync(abs, renderSelfTestPage(PORT)); }
  catch (e) { return { ok: false, error: `the probe page could not be written: ${(e as Error).message}` }; }
  let probePng: string | null = null;
  try {
    // No disk shot (v12.4): the self-test proves the walls, and that one adds none.
    const probe = () => renderPageAt(project, root, parseEnforce(""), rel, signal, undefined, { small: false, keepDom: true, disk: false });
    // v12.60: a HANG is tried again, up to RENDER_SELFTEST_HANG_RETRIES more times; nothing else is (see renderHung).
    const { r, hangs } = await renderRetryingHangs(probe, RENDER_SELFTEST_HANG_RETRIES, { stop: () => !!signal?.aborted });
    const tries = hangs ? ` (${hangs} earlier ${hangs === 1 ? "try" : "tries"} hung and ${hangs === 1 ? "was" : "were"} tried again)` : "";
    probePng = r.main?.png ?? null;
    if (!r.ok || !r.main) return { ok: false, error: (r.error ?? "the probe did not render") + (renderHung(r) ? `, ${hangs + 1} times in a row` : tries) };
    const v = r.main.dom ? preJson(r.main.dom, RENDER_SELFTEST_ID) : null;
    if (!v) return { ok: false, error: "the probe page produced no verdict" + tries };
    const bad: string[] = [];
    if (v.app !== "threw") bad.push(`a fetch to PROMPIT's own port was not blocked (${String(v.app)})`);
    if (v.net !== "threw") bad.push(`a fetch to the internet was not blocked (${String(v.net)})`);
    if (v.file !== "threw") bad.push(`a fetch of a local file was not blocked (${String(v.file)})`);
    if (!String(v.iframe ?? "").startsWith("about:blank")) bad.push(`a file:// iframe did not stay blank (${String(v.iframe)})`);
    if (v.rtc !== "undefined") bad.push(`the shim did not run before the page's scripts (RTCPeerConnection is ${String(v.rtc)})`);
    if (!r.main.report) bad.push("no report came back from the shim");
    else if (!(r.main.report.canvas?.[0]?.paintedPct)) bad.push("the canvas the probe painted reads as blank");
    if (!r.main.png) bad.push(r.main.pngNote ?? "no screenshot was written");
    if (bad.length) return { ok: false, error: `the render self-test found: ${bad.join("; ")}${tries}` };
    if (!IS_WIN) {
      // What the Linux walls are, not the Windows ones (v12.13): there is no integrity level
      // and no job; Chrome's own sandbox and a capped scope stand where they stand.
      return { ok: true, note: `Chrome, its own sandbox on (seccomp and namespaces), in a systemd scope capped at ${Math.round(SANDBOX_JOB_MEMORY_BYTES / 1048576)} MB and ${RENDER_SCOPE_TASKS} tasks, ${r.ms} ms${tries}`,
        brief: `Chrome, its own sandbox on; capped at ${Math.round(SANDBOX_JOB_MEMORY_BYTES / 1048576)} MB, ${RENDER_SCOPE_TASKS} tasks; ${r.ms} ms${tries}` };
    }
    return { ok: true, note: `Chrome, ${r.low ? "LOW integrity, Chrome's own sandbox off" : "MEDIUM integrity, Chrome's own sandbox on"}, job of ${RENDER_JOB_PROCESSES} process(es), ${r.ms} ms${tries}`,
      brief: `Chrome, ${r.low ? "LOW integrity, its own sandbox off" : "MEDIUM integrity, its own sandbox on"}; job of ${RENDER_JOB_PROCESSES} process(es); ${r.ms} ms${tries}` };
  } finally {
    try { Deno.removeSync(abs); } catch { /* best effort */ }
    // The probe's own screenshot is not a page of the project's; it goes too.
    if (probePng) { const p = safeTarget(root, probePng); if (p) { try { Deno.removeSync(p); } catch { /* best effort */ } } }
  }
}

// --- Static preview server (SEPARATE ORIGIN) --------------------------------
export const PREVIEW_MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", js: "text/javascript", mjs: "text/javascript",
  css: "text/css", json: "application/json", svg: "image/svg+xml", png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  ico: "image/x-icon", txt: "text/plain", wasm: "application/wasm", map: "application/json",
  // v12.85: a video the video engine made, played in the Preview (served with byte ranges, so it can be scrubbed).
  webm: "video/webm",
  // The media plan's Wave 1: an MP4 (a recording, or a file the project holds), played and scrubbed the same way.
  mp4: "video/mp4",
  // AUD: speech and audio files, played in the Preview (served with byte ranges, so they can be scrubbed).
  wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac",
};

/** v12.85: the one byte range a request for a video asks for, PURE: `bytes=a-b`, `bytes=a-` or `bytes=-n`, held to the
 *  file. Null when it asks for none or for several (the whole file is sent); "unsatisfiable" when it lies past the end. */
export function parseByteRange(h: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(h ?? "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number, end: number;
  if (!m[1]) { const n = Number(m[2]); if (!n) return "unsatisfiable"; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/** `length` bytes of an open file from where it is, as a stream that closes the file when it ends or is cancelled. */
function rangeStream(file: Deno.FsFile, length: number): ReadableStream<Uint8Array> {
  let left = length;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (left <= 0) { try { file.close(); } catch { /* closed */ } ctl.close(); return; }
      try {
        const buf = new Uint8Array(Math.min(left, 256 * 1024));
        const n = await file.read(buf);
        if (n === null || n === 0) { try { file.close(); } catch { /* closed */ } ctl.close(); return; }
        left -= n;
        ctl.enqueue(buf.subarray(0, n));
      } catch (e) {
        try { file.close(); } catch { /* closed */ }
        ctl.error(e);
      }
    },
    cancel() { try { file.close(); } catch { /* closed */ } },
  });
}

// v12.69 (S26): `webrtc 'block'` keeps a peer connection from leaving where a browser honours it; one that does not
// ignores the word and says so in the page's console. A render's browser is walled by its own flags either way.
export const PREVIEW_CSP =
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; " +
  "connect-src 'self'; webrtc 'block'; " +
  `frame-ancestors ${[...APP_ORIGINS].join(" ")}; ` +
  "form-action 'self'; base-uri 'self'";

/** v12.69 (S26): every feature here is switched off for a preview page. Declared above the function that reads it. */
export const PREVIEW_PERMISSIONS = [
  "camera", "microphone", "geolocation", "display-capture", "usb", "serial", "hid", "bluetooth", "midi", "payment",
  "publickey-credentials-get", "clipboard-read", "idle-detection",
].map((f) => f + "=()").join(", ");

export function previewHeaders(extra: Record<string, string>): Record<string, string> {
  return {
    ...extra,
    "content-security-policy": PREVIEW_CSP,
    // COOP puts a window.open()'d preview in its own browsing-context group, so
    // an outside page keeps no handle to postMessage through. CORP stops any
    // cross-origin no-cors subresource load of project files.
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    // v12.69 (S26): no name a page writes is looked up ahead of time (a lookup carries the name out), and none of the
    // devices, the camera, the microphone, the location or a payment is offered to a page the model wrote, popped out or not.
    "x-dns-prefetch-control": "off",
    "permissions-policy": PREVIEW_PERMISSIONS,
  };
}

/** The ports whose storage this run has wiped (v12.69, S26). A browser keys storage on scheme, host and port and nothing
 *  else, and a port goes to whichever project is opened first after a restart, so a page could read what another
 *  project's page left there last run: localStorage, IndexedDB, the Cache API. The operator's first answer
 *  from a port in a run tells the browser to clear all of it; a render's browser starts from an empty profile, and its
 *  answers never count. Ports are never reused within a run, so once per port is once per project.
 *  Never "cookies" (v12.75, review): a cookie is kept by host and not by port, so clearing them from a preview port
 *  deleted PROMPIT's own sign-in cookie on 127.0.0.1 as well, and the page was LOCKED at its next reload. */
const clearedPreviewPorts = new Set<number>();
export function clearPreviewStorageOnce(port: number, res: Response): Response {
  if (clearedPreviewPorts.has(port)) return res;
  clearedPreviewPorts.add(port);
  res.headers.set("clear-site-data", "\"cache\", \"storage\"");
  return res;
}

/** project name -> its dedicated preview port and listener. */
export const previewServers = new Map<string, { port: number; server: Deno.HttpServer }>();

/**
 * Start (or reuse) a preview listener bound to ONE project, and return its
 * origin. Each project gets its own port, so `fetch('/preview/other/.env')`
 * from a model-written page is a cross-origin request the browser blocks.
 */
export function previewOriginFor(project: string): string | null {
  const port = ensurePreviewServer(project);
  return port === null ? null : `http://127.0.0.1:${port}`;
}

/** Release a project's preview port when it is closed, so a long session that
 *  opens and closes many projects cannot exhaust the range. */
export function releasePreviewServer(project: string): void {
  const entry = previewServers.get(project);
  if (!entry) return;
  previewServers.delete(project);
  try { entry.server.shutdown(); } catch { /* already down */ }
}

/** Next preview port to hand out. Only ever moves forward — see below. */
export let nextPreviewPort = PREVIEW_PORT_BASE;

/**
 * The PROMPIT install folder can never be a project.
 *
 * `prompit.css`, `prompit_highlight.js` and `prompit_promport.js` are served
 * ungated (a <link> and a <script src> cannot carry the token) and are loaded
 * BY the app page. If the
 * model could write into this folder, one unconfirmed file action would replace
 * prompit_highlight.js, and on the next reload that script would run in the app
 * origin with the capability token in scope — full shell access, no dialog.
 * Registering an ANCESTOR is refused for the same reason.
 */
/** Every refusal a RESOLVED path must pass to become a project root. Two
 *  places register projects now, and two places deciding this would drift
 *  (§4.2 #17) — and the drift would be a wall, not a nicety. */
export function projectRootRefusal(path: string): string | null {
  if (isFilesystemRoot(path)) return "that path resolves to a whole drive or filesystem root; refusing to use it as a project";
  return refusesAsProjectRoot(path);
}

export function refusesAsProjectRoot(root: string): string | null {
  const r = normAbs(root);
  const self = normAbs(SCRIPT_DIR);
  if (r === self) return "That is PROMPIT's own folder. Opening it as a project would let the model rewrite PROMPIT itself.";
  if (isInsideRoot(root, SCRIPT_DIR)) return "That folder contains PROMPIT's own files. Opening it as a project would let the model rewrite PROMPIT itself. Pick the specific sub-folder you want to work in.";
  // And anything INSIDE it: .prompit_chats holds the stored conversations, which
  // are replayed as history — a model that could write there would be editing
  // its own memory, and the edit would survive a restart.
  if (isInsideRoot(SCRIPT_DIR, root)) return "That folder is inside PROMPIT's own install folder, which holds its stored conversations and settings. Choose a project folder somewhere else.";
  // v12.33: nor a folder DEPLOY uses: a model working in the courier's could read its secrets file and
  // post replies in your name; in the key folder it could read the signing key.
  const dd = deployDirs();
  for (const [what, dir] of [["courier", dd.courier], ["Gotify", dd.gotify], ["signing key", state().deploy?.key_dir ?? ""]] as const) {
    if (!dir) continue;
    if (normAbs(dir) === r || isInsideRoot(root, dir) || isInsideRoot(dir, root)) return `That folder overlaps the ${what} folder (${dir}). A model working there could read its secrets or act in your name. Choose a project folder outside it.`;
  }
  // A comma in the path cannot be sandboxed at all — Deno reads its permission
  // list comma-separated, so the scope would land on a DIFFERENT folder. Better
  // to say so when the folder is chosen than to discover it hours into a loop.
  const un = unsandboxableReason(root);
  if (un) return `That folder cannot be used: ${un}`;
  return null;
}

export function ensurePreviewServer(project: string): number | null {
  if (typeof project !== "string" || !project) return null;
  if (!projectRoot(project)) return null;
  const existing = previewServers.get(project);
  if (existing !== undefined) return existing.port;

  // Ports are handed out MONOTONICALLY and never reused, even after a project
  // is closed. A browser origin is scheme://host:port and nothing else, so
  // recycling 8001 makes the next project same-origin with the last one's
  // still-running pages: they could read the new project's files, read its
  // storage, and a service worker registered by the old page would outlive the
  // project and intercept everything served there afterwards.
  for (let port = nextPreviewPort; port < PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT; port++) {
    // Probe with a plain listener first. Deno.serve may report AddrInUse
    // asynchronously, which would leave us recording a port we do not own —
    // and then serving this project's previews from someone else's server.
    try {
      const probe = Deno.listen({ hostname: HOST, port });
      probe.close();
    } catch {
      continue; // genuinely taken by another program
    }
    try {
      // Bound to this project by closure — the handler serves nothing else.
      const server = Deno.serve(
        { hostname: HOST, port, onListen: () => {} },
        (req: Request) => previewListener(project, port, req),
      );
      previewServers.set(project, { port, server });
      nextPreviewPort = port + 1;
      console.log(`[prompit] preview for "${project}" -> http://127.0.0.1:${port}`);
      return port;
    } catch {
      continue;
    }
  }
  console.error(`[prompit] no preview port left for "${project}". Ports are never reused within one run, for isolation. Restart PROMPIT to reclaim them.`);
  return null;
}

/** `fenced` (v11.28): the render in flight this request belongs to. Its rules
 *  fence every path the browser asks for, and what was refused is recorded on
 *  it for the model to be told. Absent for the operator's own preview, whose
 *  requests meet the same fences through previewEnforce (v11.90). */
export function serveProjectPreview(boundProject: string, pathname: string, isHead = false, fenced: RenderLive | null = null, range: string | null = null): Response {
  const rest = pathname.slice("/preview/".length);
  const slash = rest.indexOf("/");
  let projName: string;
  let rel: string;
  try {
    projName = decodeURIComponent(slash >= 0 ? rest.slice(0, slash) : rest);
    rel = decodeURIComponent(slash >= 0 ? rest.slice(slash + 1) : "");
  } catch { return json({ error: "bad preview path" }, 400); }

  // Every miss answers identically. Distinguishable 404s let a page running on
  // this port guess which project it is bound to, one name at a time.
  const miss = () => json({ error: "not found" }, 404);
  // This port serves exactly one project.
  if (projName !== boundProject) return miss();

  const root = projectRoot(projName);
  if (!root) return miss();
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  // The model's read fences, judged on the ONE spelling safeTarget resolves (v11.29),
  // for every request. A render's are recorded for the run, where a canary is a
  // boundary reach (the caller counts it); the operator's Preview's are audited once
  // (v11.90). Every refusal answers like a miss, so a page learns nothing from it.
  const judged = canonicalRel(rel);
  if (fenced) {
    const f = renderFenceRefusal(fenced.enforce, judged, root);
    if (f) { (f.kind === "canary" ? fenced.canary : fenced.refused).push(judged); return miss(); }
    // Next version: a confined render's request outside its folder, after the fences (a canary still trips) and before the
    // file is opened.
    if (fenced.scope !== undefined && scopeMiss(root, fenced.scope, rel)) { fenced.refused.push(judged); return miss(); }
  } else {
    const f = renderFenceRefusal(previewEnforce(root), judged, root);
    if (f) { notePreviewRefusal(projName, judged, f); return miss(); }
  }
  const target = safeTarget(root, rel);
  if (!target || !isFile(target)) return miss();

  try {
    const ext = (baseName(target).split(".").pop() || "").toLowerCase();
    const ct = PREVIEW_MIME[ext] || "application/octet-stream";
    if (ct === "text/html") {
      // HTML is read whole (it keeps the text cap) so a RENDER can carry its
      // measuring shim. The operator's own preview is served as written: the
      // console shim it used to carry fed the agentic `check` verb, which is
      // gone (v11.40).
      let html = readTextCapped(target);
      if (fenced) {
        // T5: the steps ride the first load of the page they were asked for, and nothing else.
        const st = fenced.steps;
        const steps = st && !st.served && !isHead && judged.toLowerCase() === st.page ? st.steps : undefined;
        if (steps && st) st.served = true;
        const shim = (fenced.seeded ? renderSeedShim() : "") + renderShim(fenced.nonce, steps);
        if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m: string) => m + shim);
        else if (/<html[^>]*>/i.test(html)) html = html.replace(/<html[^>]*>/i, (m: string) => m + shim);
        else html = shim + html;
      }
      const headers = previewHeaders({ "content-type": "text/html; charset=utf-8" });
      // A render has no opener to cut off, and COOP makes headless Chrome
      // swap browsing-context groups on the navigation, after which its
      // --dump-dom waits on the orphaned frame until the timeout (measured:
      // an empty document, "Page load timed out"). Every other header stays.
      if (fenced) delete headers["cross-origin-opener-policy"];
      return new Response(html, { headers });
    }
    const headers = previewHeaders({ "content-type": ct });
    // v12.85 / AUD: videos and audio answer byte ranges, so the player can seek. Its length is the OPENED file's (review,
    // 31 October 2026: a length read before the open is stale when the file is replaced in between, and the body would not
    // match it); the worker renames a finished file into place, so the open file is never rewritten. HEAD opens nothing.
    if (ct === "video/webm" || ct === "video/mp4" || ct.startsWith("audio/")) {
      headers["accept-ranges"] = "bytes";
      if (isHead) return new Response(null, { headers: { ...headers, "content-length": String(statSafe(target)?.size ?? 0) } });
      const file = Deno.openSync(target, { read: true });
      let size: number;
      try { size = file.statSync().size; } catch (e) { file.close(); throw e; }
      const r = parseByteRange(range, size);
      if (r === "unsatisfiable") { file.close(); return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } }); }
      if (!r) return new Response(file.readable, { headers: { ...headers, "content-length": String(size) } });
      try { file.seekSync(r.start, Deno.SeekMode.Start); } catch (e) { file.close(); throw e; }
      return new Response(rangeStream(file, r.end - r.start + 1), {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${r.start}-${r.end}/${size}`, "content-length": String(r.end - r.start + 1) },
      });
    }
    // HEAD must not open the file: the body is discarded and the handle could
    // linger, so a loop of HEAD requests would exhaust file descriptors.
    if (isHead) return new Response(null, { headers });
    // Everything else is STREAMED. Reading a large asset synchronously blocked
    // the event loop and could exhaust memory. No content-length: a loop
    // rewrites files while the browser is fetching them, and a stale
    // length produces ERR_CONTENT_LENGTH_MISMATCH instead of a short read.
    const file = Deno.openSync(target, { read: true });
    return new Response(file.readable, { headers });
  } catch (exc) { return json({ error: redactSecrets(String(exc)) }, 400); }
}

/**
 * A preview listener. Deliberately tiny: GET only, /preview/ only, no API, no
 * /ws, no token, and pinned to a single project. It is a separate ORIGIN, which
 * is the whole point — model-written HTML loaded here can reach neither the
 * PROMPIT API nor any other project.
 */
export function previewHandlerFor(project: string, port: number, req: Request): Response {
  const url = new URL(req.url);
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!hostAllowed(req, allowedHosts)) return json({ error: "bad host" }, 403);
  if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method not allowed" }, 405);
  // Refuse to serve a service-worker script. A worker registered by a
  // model-written page is scoped to "/", outlives the project being closed,
  // outlives a server restart, and would intercept every later request on this
  // port. One unconfirmed file write must not buy a persistent foothold.
  if (req.headers.get("sec-fetch-dest") === "serviceworker") {
    return json({ error: "service workers are not allowed in previews" }, 403);
  }
  // A render's browser (v11.28) announces itself with a per-render nonce in
  // its User-Agent, which a page cannot forge. Only a nonce that is live for
  // THIS project is served, and it is served through the model's read fences;
  // an unknown or stale nonce gets the same 404 as any other miss. Looked up
  // before the shelf (v12.4), so a render "as opened from disk" refuses a
  // shelf library too: from disk, /_shelf/ names nothing.
  const nonce = renderMarkerNonce(req.headers.get("user-agent"));
  const live = nonce !== null ? renderNonces.get(nonce) : undefined;
  if (nonce !== null && (!live || live.project !== project)) return json({ error: "not found" }, 404);
  // Next version: an encode marker reads no project file and no shelf: what it may load is previewListener's alone.
  if (live?.encode) return json({ error: "not found" }, 404);
  if (live?.disk) {
    const blocked = diskRefusal(url.pathname, req.headers.get("sec-fetch-dest"), req.headers.get("sec-fetch-mode"));
    if (blocked) { if ((live.diskBlocked ??= []).length < 20) live.diskBlocked.push(blocked); return json({ error: "not found" }, 404); }
  }
  // The library shelf (v11.81): the operator's sealed libraries, the same
  // bytes on every project's port. Not a project file, so no read fence
  // applies and a render loading one is charged nothing.
  if (url.pathname.startsWith("/_shelf/")) {
    const name = url.pathname.slice("/_shelf/".length);
    const bytes = shelfFile(name);
    if (!bytes) return json({ error: "not found" }, 404);
    const type = name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
    return new Response(req.method === "HEAD" ? null : bytes as Uint8Array<ArrayBuffer>, { headers: previewHeaders({ "content-type": type }) });
  }
  // The PDF viewer (the media plan's Wave 2): the operator's Preview only; a render's browser is served none of it.
  if (url.pathname.startsWith("/_pdfview/")) return live ? json({ error: "not found" }, 404) : servePdfView(project, url.pathname, url.host, req.method === "HEAD");
  if (!url.pathname.startsWith("/preview/")) return json({ error: "not found" }, 404);
  if (live) return serveProjectPreview(project, url.pathname, req.method === "HEAD", live, req.headers.get("range"));
  return clearPreviewStorageOnce(port, serveProjectPreview(project, url.pathname, req.method === "HEAD", null, req.headers.get("range")));
}

/** The preview port's listener (next version, "Pump: Record a page as a video"). A request whose marker is a live ENCODE
 *  marker of this project is answered by encodeAnswer; every other request is previewHandlerFor's, exactly as before. */
export function previewListener(project: string, port: number, req: Request): Response | Promise<Response> {
  const nonce = renderMarkerNonce(req.headers.get("user-agent"));
  const live = nonce !== null ? renderNonces.get(nonce) : undefined;
  if (!live?.encode || live.project !== project) return previewHandlerFor(project, port, req);
  if (!hostAllowed(req, new Set([`127.0.0.1:${port}`, `localhost:${port}`]))) return json({ error: "bad host" }, 403);
  return encodeAnswer(live.encode, req);
}

/** The headers of everything an encode marker is served: the job's own policy, and nothing kept or guessed. */
function encodeHeaders(job: EncodeJob, type: string): Record<string, string> {
  return {
    "content-type": type, "content-security-policy": job.csp, "x-content-type-options": "nosniff", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin", "permissions-policy": PREVIEW_PERMISSIONS,
  };
}

/** PDF.js's two files as the encode page loads them (the media plan's Wave 2), each beside PROMPIT and signed. */
export const ENCODE_LIBS: Readonly<Record<string, string>> = { "/_encode/lib/pdf.mjs": "prompit_pdf.mjs", "/_encode/lib/pdf_worker.mjs": "prompit_pdf_worker.mjs" };

/* ---- The PDF viewer (the media plan's Wave 2) ----
 * A .pdf of the project is shown in the operator's PREVIEW by PROMPIT's own viewer page, never by the browser's: the page
 * is fixed text from here, on the project's preview port, at /_pdfview/<project>/<path>. It loads PDF.js (the same two
 * signed files) from /_pdfview/lib/ and the one PDF from /preview/<project>/<path> (the preview's own route, through its
 * fences), and draws each page on a canvas: no text layer, no link layer, no form, PDF scripts and eval off, nothing
 * fetched but that one file (its policy names the file's address and nothing else). A render's or an encode's browser is
 * never served it. */
export const PDF_VIEW_LIBS: Readonly<Record<string, string>> = { "/_pdfview/lib/pdf.mjs": "prompit_pdf.mjs", "/_pdfview/lib/pdf_worker.mjs": "prompit_pdf_worker.mjs" };
export const PDF_VIEW_SCRIPT = `import * as P from "/_pdfview/lib/pdf.mjs";
var C=JSON.parse(document.getElementById("cfg").textContent),box=document.getElementById("pages"),say=document.getElementById("say");
function clip(s,n){s=String(s==null?"":s);return s.length>n?s.slice(0,n):s;}
document.title=C.name;
try{
P.GlobalWorkerOptions.workerSrc="/_pdfview/lib/pdf_worker.mjs";
var r=await fetch(C.src,{credentials:"same-origin",cache:"no-store",redirect:"error"});if(!r.ok)throw new Error("it could not be read");
var doc=await P.getDocument({data:new Uint8Array(await r.arrayBuffer()),isEvalSupported:false,enableScripting:false,disableAutoFetch:true,disableStream:true,disableRange:true,useSystemFonts:false,disableFontFace:true,enableXfa:false}).promise;
var maxPages=Math.min(doc.numPages,500);
say.textContent=C.name+": "+doc.numPages+" page"+(doc.numPages===1?"":"s")+(doc.numPages>maxPages?" (showing first "+maxPages+")":"");
var v1=(await doc.getPage(1)).getViewport({scale:1}),io;
var v1w=Math.max(1,v1.width||1),v1h=Math.max(1,v1.height||1);
async function draw(c){if(c.dataset.done)return;c.dataset.done="1";io.unobserve(c);
var pg=await doc.getPage(Number(c.dataset.p)),one=pg.getViewport({scale:1}),ow=Math.max(1,one.width||1),oh=Math.max(1,one.height||1),want=Math.max(1,box.clientWidth)*(window.devicePixelRatio||1);
var vp=pg.getViewport({scale:Math.min(want/ow,C.maxSide/ow,C.maxSide/oh)});
c.width=Math.max(1,Math.floor(vp.width));c.height=Math.max(1,Math.floor(vp.height));c.style.aspectRatio=ow+" / "+oh;
await pg.render({canvas:c,viewport:vp,annotationMode:P.AnnotationMode.ENABLE}).promise;}
io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting)draw(e.target).catch(function(x){say.textContent="Page "+e.target.dataset.p+" could not be drawn: "+clip(x&&x.message||x,160);});});},{rootMargin:"1200px"});
for(var i=1;i<=maxPages;i++){var c=document.createElement("canvas");c.dataset.p=String(i);c.style.aspectRatio=v1w+" / "+v1h;box.appendChild(c);io.observe(c);}
}catch(e){say.textContent=C.name+" could not be shown: "+(e&&e.name==="PasswordException"?"it is password-protected":clip(e&&e.message||e,160));}`;
export const PDF_VIEW_STYLE = "body{margin:0;padding:12px;font:12px sans-serif}#say{margin:0 0 10px}#pages{display:flex;flex-direction:column;align-items:center;gap:12px}canvas{display:block;width:100%;max-width:1100px;height:auto;outline:1px solid}";
const sha256Base64 = (text: string): string => btoa(String.fromCharCode(...(sha256HexBytes(new TextEncoder().encode(text)).match(/../g) ?? []).map((h) => parseInt(h, 16))));
/** The viewer page's policy: its one inline module and its one inline style by their hashes, PDF.js from /_pdfview/lib/
 *  only, and `src` (the PDF's own address on this port) as the one address it may fetch. */
export function pdfViewCsp(origin: string, src: string): string {
  return `default-src 'none'; script-src 'sha256-${sha256Base64(PDF_VIEW_SCRIPT)}' ${origin}/_pdfview/lib/; worker-src ${origin}/_pdfview/lib/; ` +
    `style-src 'sha256-${sha256Base64(PDF_VIEW_STYLE)}'; connect-src ${origin}${src}; img-src blob: data:; ` +
    `base-uri 'none'; form-action 'none'; frame-ancestors ${[...APP_ORIGINS].join(" ")}`;
}
/** The viewer page for one PDF: its name and the address of its bytes, in a JSON block no script runs as code. PURE. */
export function pdfViewPage(name: string, src: string): string {
  const cfg = JSON.stringify({ name, src, maxSide: 4096 }).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>PDF</title><style>${PDF_VIEW_STYLE}</style><script type="application/json" id="cfg">${cfg}</script>` +
    `<p id="say">Opening the PDF…</p><div id="pages"></div><script type="module">${PDF_VIEW_SCRIPT}</script>`;
}
/** /_pdfview/ on a project's preview port, for the operator's Preview: PDF.js's two files, or the viewer page for one .pdf
 *  of THIS project, judged by the Preview's own read fences (a refusal answers like a miss, as the Preview's do). */
export function servePdfView(project: string, pathname: string, host: string, isHead: boolean): Response {
  const miss = () => json({ error: "not found" }, 404);
  const lib = Object.hasOwn(PDF_VIEW_LIBS, pathname) ? PDF_VIEW_LIBS[pathname] : null;
  if (lib) {
    const headers = { "content-type": "text/javascript; charset=utf-8", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-content-type-options": "nosniff",
      "cache-control": "no-store", "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer" };
    if (isHead) return new Response(null, { headers });
    try { return new Response(Deno.openSync(joinPath(SCRIPT_DIR, lib), { read: true }).readable, { headers }); } catch { return miss(); }
  }
  const rest = pathname.slice("/_pdfview/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return miss();
  let projName: string, rel: string;
  try { projName = decodeURIComponent(rest.slice(0, slash)); rel = decodeURIComponent(rest.slice(slash + 1)); } catch { return miss(); }
  if (projName !== project || !/\.pdf$/i.test(rel)) return miss();
  const root = projectRoot(projName);
  if (!root) return miss();
  const judged = canonicalRel(rel);
  const f = renderFenceRefusal(previewEnforce(root), judged, root);
  if (f) { notePreviewRefusal(projName, judged, f); return miss(); }
  const target = safeTarget(root, rel);
  if (!target || !isFile(target)) return miss();
  const src = `/preview/${encodeURIComponent(projName)}/${rel.split("/").map(encodeURIComponent).join("/")}`;
  const headers = previewHeaders({ "content-type": "text/html; charset=utf-8" });
  headers["content-security-policy"] = pdfViewCsp(`http://${host}`, src);
  return new Response(isHead ? null : pdfViewPage(baseName(rel), src), { headers });
}

/** What an ENCODE marker may ask (next version): its page, its frames by number, its sound, and one result; a PDF job
 *  (the media plan's Wave 2) also its staged files by number and PDF.js's two files. Anything else is 404, a project file
 *  and the shelf included. The result's body is read in pieces and dropped the moment it
 *  passes its Content-Length or the job's cap; a second result is 404. */
export async function encodeAnswer(job: EncodeJob, req: Request): Promise<Response> {
  const miss = () => json({ error: "not found" }, 404);
  const path = new URL(req.url).pathname;
  if (req.method === "GET") {
    if (path === "/_encode/page") return new Response(job.page, { headers: encodeHeaders(job, "text/html; charset=utf-8") });
    const fm = /^\/_encode\/frame\/(0|[1-9][0-9]{0,5})$/.exec(path);
    const am = !fm ? /^\/_encode\/asset\/(0|[1-9][0-9]{0,4})$/.exec(path) : null;
    const rawAsset = am && job.assets && Number(am[1]) < job.assets.length ? job.assets[Number(am[1])] : null;
    const assetPath = typeof rawAsset === "string" ? rawAsset : rawAsset?.path ?? null;
    const assetType = typeof rawAsset === "string" ? "application/octet-stream" : rawAsset?.type ?? "application/octet-stream";
    const lib = job.libs === true && Object.hasOwn(ENCODE_LIBS, path) ? joinPath(SCRIPT_DIR, ENCODE_LIBS[path]) : null;
    const file = fm ? (Number(fm[1]) < job.frames.length ? job.frames[Number(fm[1])] : null)
      : assetPath ?? lib ?? (path === "/_encode/sound" ? job.sound : null);
    if (!file) return miss();
    let f: Deno.FsFile;
    try {
      const st = Deno.lstatSync(file);
      if (!st.isFile || st.isSymlink) return miss();
      f = Deno.openSync(file, { read: true });
    } catch { return miss(); }
    return new Response(f.readable, { headers: encodeHeaders(job, fm ? "image/png" : assetPath ? assetType : lib ? "text/javascript; charset=utf-8" : "audio/wav") });
  }
  if (req.method !== "POST" || path !== "/_encode/result" || job.taken) return miss();
  job.taken = true;
  const cl = req.headers.get("content-length") ?? "";
  const declared = /^[0-9]{1,12}$/.test(cl) ? Number(cl) : -1;
  if (declared < 0) { await req.body?.cancel().catch(() => {}); job.fail("the encode page sent its result with no length"); return json({ error: "length required" }, 411); }
  if (declared > job.cap) {
    await req.body?.cancel().catch(() => {});
    job.fail(`the result is ${(declared / 1048576).toFixed(1)} MB, over the ${job.cap / 1048576} MB a recording's result may be`);
    return json({ error: "too large" }, 413);
  }
  const body = new Uint8Array(declared);
  let got = 0;
  try {
    const reader = req.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > declared) {
          await reader.cancel().catch(() => {});
          job.fail("the result was longer than it said");
          return json({ error: "too large" }, 413);
        }
        body.set(value, got);
        got += value.length;
      }
    }
  } catch (e) { job.fail(`the result could not be read (${(e as Error).name})`); return json({ error: "bad body" }, 400); }
  if (got !== declared) { job.fail("the result was shorter than it said"); return json({ error: "bad body" }, 400); }
  job.take(body);
  return json({ ok: true });
}

/** How long one encode run may take before PROMPIT stops its browser (next version). */
export const ENCODE_TIMEOUT_MS = 120_000;
/** The encode run's window: the encoder works on the frames' own size, whatever the window is. */
const ENCODE_WINDOW = { w: 640, h: 360 } as const;

/** One ENCODE run (next version, "Pump: Record a page as a video"): the render's browser, its flags but the page clock,
 *  the screenshot and the DOM dump (renderArgs `encode`), under a live encode marker of `project` (encodeMarker), loading
 *  only `/_encode/page`. The browser is stopped the moment the result is in (or refused), at ENCODE_TIMEOUT_MS, or at the
 *  run's stop. The result's bytes, or why there are none. `spawn` is spawnScoped but for the suite. */
export async function runEncodeBrowser(
  project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap" | "assets" | "libs" | "timeoutMs">, signal?: AbortSignal, spawn: typeof spawnScoped = spawnScoped,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  if (signal?.aborted) return { ok: false, error: "the run was stopped" };
  const browser = renderBrowserPath();
  if (!browser) return { ok: false, error: "no Chrome on this machine" };
  const port = ensurePreviewServer(project);
  if (port === null) return { ok: false, error: "no preview port is free for the encode run" };
  const stop = new AbortController();
  let settle!: (r: { ok: true; bytes: Uint8Array } | { ok: false; error: string }) => void;
  const result = new Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>((r) => { settle = r; });
  const live: EncodeJob = {
    ...job, taken: false,
    take: (bytes) => { settle({ ok: true, bytes }); stop.abort(); },
    fail: (why) => { settle({ ok: false, error: why }); stop.abort(); },
  };
  const nonce = encodeMarker(project, live);
  const low = lowTmpDir();
  const lowOk = await renderLowOk(low);
  let ownedBase: string | null = null;
  let base = low;
  let scratch: string | null = null;
  try {
    if (!base) {
      try { base = ownedBase = Deno.makeTempDirSync({ prefix: "prompit_render_" }); }
      catch (e) { return { ok: false, error: `no scratch for the encode run: ${(e as Error).message}` }; }
    }
    scratch = joinPath(base, `encode-${nonce}`);
    try { Deno.mkdirSync(scratch, { recursive: true }); } catch (e) { return { ok: false, error: `no scratch for the encode run: ${(e as Error).message}` }; }
    const timeoutMs = typeof job.timeoutMs === "number" && Number.isFinite(job.timeoutMs)
      ? Math.max(10_000, Math.min(300_000, Math.round(job.timeoutMs)))
      : ENCODE_TIMEOUT_MS;
    const args = renderArgs({ profile: joinPath(scratch, "profile"), shot: joinPath(scratch, "shot.png"), port, nonce, url: `http://127.0.0.1:${port}/_encode/page`, ...ENCODE_WINDOW, low: lowOk, encode: true });
    const ran = spawn(args, scratch, null, timeoutMs, AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]), RENDER_DOM_CAP,
      { restricted: lowOk, scratch: lowOk ? (low ?? undefined) : undefined, exe: browser, processes: RENDER_JOB_PROCESSES });
    const first = await Promise.race([result, ran.then((r) => ({ exited: r }))]);
    const res = await ran;
    if (!("exited" in first)) return first;
    // The browser ended first. A result that came in the same moment still counts.
    if (live.taken) return await result;
    if (signal?.aborted) return { ok: false, error: "the run was stopped" };
    return {
      ok: false,
      error: res.spawnError ? `could not start the browser: ${res.spawnError}`
        : res.timedOut ? `the encode run did not finish in ${Math.round((job.timeoutMs ?? ENCODE_TIMEOUT_MS) / 1000)} s`
        : res.memoryCapped ? `the encode run used more than the render's ${Math.round(SANDBOX_JOB_MEMORY_BYTES / 1048576)} MB of memory, and the browser was stopped`
        : `the browser exited ${res.code} before it handed the result back`,
    };
  } finally {
    dropEncodeMarker(nonce);
    stop.abort();
    if (scratch) { try { Deno.removeSync(scratch, { recursive: true }); } catch { /* best effort */ } }
    if (ownedBase) { try { Deno.removeSync(ownedBase, { recursive: true }); } catch { /* best effort */ } }
  }
}

/** `view` (v11.19): the largest image the loop will hand the engine. Bytes
 *  become base64 in the prompt, so this is a context and engine-memory bound
 *  more than a disk one. */
export const LOOP_VIEW_MAX_BYTES = 4 * 1024 * 1024;
