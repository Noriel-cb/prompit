// prompit_auth.ts
// Request authentication: the per-launch token from header, query or cookie, the constant-time compare, and the Host and Origin checks. Three of the four load-bearing parts of the trust model are these seven declarations.
//
// Moved out of prompit_server.ts byte-for-byte (v11.59). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { TOKEN_HEADER, APP_ORIGINS, AUTH_TOKEN } from "./prompit_config.ts";
import { rememberSecret } from "./prompit_secrets.ts";

// v12.69 (S15): the launch token is a live credential (the page, the API, the socket), so redactSecrets masks it like
// any other secret wherever output is redacted: transcripts, the engine's log, crash and error text. The start banner
// prints it by design with console.log, which is not redacted.
rememberSecret(AUTH_TOKEN);

export const AUTH_COOKIE = "prompit_auth";

/** Parse one cookie by name. No dependency, no library, exact-match on the key. */
export function cookieValue(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Where the capability token may come from, in order.
 *
 * The COOKIE is what makes it possible to keep the token out of the address
 * bar. In the URL it ends up in browser history, in session restore, and — on
 * a browser signed into an account — synced to that account, which carries a
 * live shell-access credential off the machine. The cookie is set once, on the
 * first authenticated load, and is `SameSite=Strict; HttpOnly`, so script
 * cannot read it and no OTHER SITE can cause it to be sent.
 *
 * WHAT IT DOES NOT DO, corrected in v11.30: it does not keep the PREVIEW
 * origin out. Cookies are port-blind and `SameSite` is same-SITE, and both
 * ignore the port, so `127.0.0.1:8001` — a preview, serving pages the MODEL
 * wrote — is the same cookie jar and the same site as the app on 8000. A
 * request from a preview page to the API carries this cookie and passes
 * `authOk`. Three other things hold that split and they are the ones to keep:
 *
 *   1. `originAllowed` — anything with an `Origin` (every fetch, XHR and form
 *      POST from the preview) names the preview origin, which is not in
 *      APP_ORIGINS, and is refused before it reaches a handler.
 *   2. PREVIEW_CSP and COOP — what a preview page may connect to at all, and
 *      the severed `opener` that stops it reaching into the app's window.
 *   3. GET-PURITY — a top-level NAVIGATION carries no `Origin`, so it is the
 *      one authenticated channel the first two do not close. It is harmless
 *      only because every state-changing route is POST or PUT, and the
 *      same-origin policy keeps the response unreadable. A mutating GET
 *      would hand a model-written page a working API call; a test in the
 *      suite pins the whole route table against exactly that.
 */
export function tokenFrom(req: Request, url: URL): string | null {
  const h = req.headers.get(TOKEN_HEADER);
  if (h) return h;
  const q = url.searchParams.get("t");
  if (q) return q;
  return cookieValue(req, AUTH_COOKIE);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Rejects DNS rebinding: an attacker domain pointed at 127.0.0.1 sends its own Host. */
export function hostAllowed(req: Request, allowed: Set<string>): boolean {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  return allowed.has(host);
}

/**
 * Rejects cross-origin callers. A same-origin browser GET carries no Origin,
 * which is why an absent Origin is tolerated here — the token, not this check,
 * is what makes the absence safe.
 */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  return APP_ORIGINS.has(origin.toLowerCase());
}

/** Every value sent under one cookie name, in the order the browser sent them (v12.69). */
export function cookieValues(req: Request, name: string): string[] {
  const raw = req.headers.get("cookie");
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim());
  }
  return out;
}

/** Audit M7.2: told of each request that PRESENTED a launch token and did not match (a header, an address or a cookie
 *  named prompit_auth). A request with no token at all is not told: the token gate is how a fresh tab starts. Set once by
 *  the app's router (prompit_http.ts); null tells no one. */
let authRefusedHook: (() => void) | null = null;
export function onAuthRefused(fn: (() => void) | null): void { authRefusedHook = fn; }

export function authOk(req: Request, url: URL): boolean {
  const ok = authMatch(req, url);
  if (!ok && authRefusedHook && (req.headers.get(TOKEN_HEADER) || url.searchParams.get("t") || cookieValues(req, AUTH_COOKIE).length)) {
    try { authRefusedHook(); } catch { /* the gate's answer never depends on its watch */ }
  }
  return ok;
}

function authMatch(req: Request, url: URL): boolean {
  // The header and the address are judged as before: the first one present decides.
  const h = req.headers.get(TOKEN_HEADER);
  if (h) return constantTimeEqual(h, AUTH_TOKEN);
  const q = url.searchParams.get("t");
  if (q) return constantTimeEqual(q, AUTH_TOKEN);
  // v12.69 (S5): EVERY prompit_auth cookie, not the first. Cookies ignore the port, so a model-written page on a
  // preview port could set `prompit_auth=x; Path=/api/`, which the browser sends BEFORE the real cookie (a longer
  // path first). Reading only the first locked the page out after a reload, its HALT and STOP ALL with it, while a
  // Prop kept running. It cannot overwrite the real one: that cookie is HttpOnly. A shadow adds no credential, so
  // trying each value accepts nothing the real cookie did not.
  return cookieValues(req, AUTH_COOKIE).some((c) => constantTimeEqual(c, AUTH_TOKEN));
}
