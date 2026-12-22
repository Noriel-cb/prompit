// prompit_assets.ts
// What the app listener serves that is not an API (v11.65): the page and its CSP, the stylesheet, the signed script assets, and the token gate.
//
// Moved out of prompit_server.ts byte-for-byte (v11.65). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { PORT, SCRIPT_DIR, STYLESHEET_FILE, FRONTEND_FILE, AUTH_TOKEN } from "./prompit_config.ts";
import { joinPath } from "./prompit_core.ts";
import { AUTH_COOKIE } from "./prompit_auth.ts";
import { json } from "./prompit_wire.ts";
import { state } from "./prompit_state.ts";

/**
 * CSP for the app page. This origin holds the launch token and can open /ws, so
 * a single injected third-party script here would be full RCE. Everything is
 * pinned to 'self'.
 *
 * 'unsafe-inline' is needed for script-src because the markup uses inline
 * onclick handlers, and for style-src because of inline style attributes. It
 * still blocks EXTERNAL scripts and styles, which is the actual threat.
 * frame-src allows any loopback port because previews get one port per project.
 */
export const APP_CSP =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; " +
  // v12.85: the approval window plays the request's video from a blob the page made of the bytes it fetched.
  "media-src 'self' blob:; " +
  "font-src 'self' data:; " +
  `connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; ` +
  "frame-src http://127.0.0.1:* http://localhost:*; " +
  "frame-ancestors 'none'; " +
  "form-action 'none'; base-uri 'self'; object-src 'none'";

/** The service logos' own policy (v12.8): an SVG opened directly is a document, and this lets it
 *  run nothing and fetch nothing. Inline style only, which Discord's file uses for its fill. */
export const LOGO_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export function serveAsset(name: string, contentType: string, extra: Record<string, string> = {}): Response {
  try {
    const body = Deno.readTextFileSync(joinPath(SCRIPT_DIR, name));
    return new Response(body, {
      headers: {
        "content-type": contentType,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        ...extra,
      },
    });
  } catch {
    return new Response(`/* ${name} not found next to prompit_server.ts */`, {
      status: 404, headers: { "content-type": contentType },
    });
  }
}

export function serveStylesheet(): Response {
  try {
    const css = Deno.readTextFileSync(STYLESHEET_FILE);
    return new Response(css, {
      headers: {
        "content-type": "text/css; charset=utf-8",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  } catch {
    return new Response("/* prompit.css not found next to prompit_server.ts */", {
      status: 404, headers: { "content-type": "text/css; charset=utf-8" },
    });
  }
}

/** v12.45: the page as served. With Neutral the saved theme, the root element carries data-theme="neutral" from the first byte,
 *  so a load never shows Void first and no inline script is needed; with Void (the default) the page is the file, byte for
 *  byte. Only the one opening tag is touched, and only when it is exactly the one the file has. */
export function pageWithTheme(html: string, theme: string | undefined): string {
  if (theme !== "neutral") return html;
  const tag = '<html lang="en">';
  const i = html.indexOf(tag);
  return i < 0 ? html : html.slice(0, i) + '<html lang="en" data-theme="neutral">' + html.slice(i + tag.length);
}

/** Stream-privacy panel blur written onto the root element from the first byte so a reload never flashes blurred panels.
 *  When no panel is blurred, returns the HTML unchanged byte-for-byte. */
export function pageWithBlur(
  html: string,
  ui: { blur_left?: boolean; blur_mid?: boolean; blur_right?: boolean } | null | undefined,
): string {
  if (!ui) return html;
  const attrs = (ui.blur_left === true ? ' data-blur-l="1"' : "")
    + (ui.blur_mid === true ? ' data-blur-m="1"' : "")
    + (ui.blur_right === true ? ' data-blur-r="1"' : "");
  if (!attrs) return html;
  const m = /<html lang="en"(?: data-theme="neutral")?>/.exec(html);
  if (!m) return html;
  const end = m.index + m[0].length - 1;
  return html.slice(0, end) + attrs + html.slice(end);
}

export function serveIndex(): Response {
  try {
    const ui = state().ui;
    const html = pageWithBlur(pageWithTheme(Deno.readTextFileSync(FRONTEND_FILE), ui?.theme), ui);
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": APP_CSP,
        // Keeps the launch token out of any Referer sent to the preview origin.
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        // Hand the token over as a cookie so the address bar does not have to
        // carry it. HttpOnly: script cannot read it, so an XSS in this origin
        // cannot steal it outright. SameSite=Strict: never attached to a
        // request originating from another SITE. No Secure flag — this is
        // http on loopback, and Secure would stop the cookie being set at all.
        //
        // A preview port is NOT another site (cookies and SameSite are both
        // port-blind), so this cookie does travel from a model-written preview
        // page to the API. `originAllowed`, PREVIEW_CSP/COOP and GET-purity are
        // what hold that boundary — see the comment on `tokenFrom`.
        "set-cookie": `${AUTH_COOKIE}=${AUTH_TOKEN}; Path=/; SameSite=Strict; HttpOnly; Max-Age=86400`,
        // COOP/CORP were on the preview responses but not on the app page.
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-origin",
        // AUD: the microphone for this page only (the composer's, while the operator records). No preview frame gets it,
        // whatever its own headers say (each preview also denies it in PREVIEW_PERMISSIONS).
        "permissions-policy": "microphone=(self)",
      },
    });
  } catch { return json({ error: "index.html not found next to prompit_server.ts" }, 404); }
}

export function serveTokenGate(): Response {
  const body = `<!doctype html><meta charset="utf-8"><title>PROMPIT, locked</title>
<body style="background:#05070f;color:#e2e8f0;font:14px ui-monospace,Consolas,monospace;padding:3rem;line-height:1.7">
<h1 style="color:#00ff66;font-size:16px;letter-spacing:.15em">PROMPIT // LOCKED</h1>
<p>This page needs the one-time launch link for the running server.</p>
<p>Start PROMPIT with <b>prompit.bat</b> and use the tab it opens, or copy the
<code>http://127.0.0.1:${PORT}/?t=...</code> URL printed in the server window.</p>
<p style="color:#64748b">The token changes every time the server starts. It is what stops
other web pages on this machine from reaching PROMPIT and running commands.</p>
</body>`;
  return new Response(body, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store" } });
}
