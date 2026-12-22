# PROMPIT desktop contract

How a desktop shell (the Tauri app in `C:\path\to\prompit-desktop`) starts, shows and stops PROMPIT.
**PROMPIT owns this file.** It is written and changed in a separate work folder (WR below) and merged to main like any
other file. The desktop side reads it from `C:\path\to\prompit\prompit` and treats it as read-only. A
change the shell needs is a request to the PROMPIT side, never an edit made on the desktop
side.

Status markers: **[in place]** already true of PROMPIT today; **[pending]** planned on the
PROMPIT side and NOT built yet: do not rely on it until this file says [in place].

---

## 1. The one rule

The shell **never edits, patches, wraps or re-orders PROMPIT's files.** It ships them as
signed. Every guardrail and monitor lives in the Deno server and the processes it starts;
the shell draws a window and nothing more. If the shell needs PROMPIT to behave
differently, that goes through the PROMPIT side's plan, build, test, merge and re-sign.

## 2. What the shell ships

- **PROMPIT's files, copied from `C:\path\to\prompit\prompit` at build time (the repository's app folder since 9 November 2026). [in place]** After
  copying, the build runs `deno run --allow-read prompit_sign.ts verify .` on the copy.
  Anything but `OK` stops the build. The copy is generated and never edited, and it is
  excluded from git.
- **The manifest's hash is recorded in the build**, so any installer can say which PROMPIT
  it contains.
- **PROMPIT is AGPL-3.0-only (3 November 2026).** Every build ships `LICENSE.md` with the
  other legal files, and says where to get the exact source it was built from (AGPL
  section 6). The shell's own licence is a separate decision, not made yet.
- **`deno.exe`, the version PROMPIT is tested on** (the version line in `CLAUDE.md` §4,
  **2.9.9 since 15 December 2026**, the operator's word; it was 2.9.8 from 22 October, 2.9.7 from 1 October, and 2.9.6,
  which the 0.2.3 builds ship, before). **For the shell:** ship `deno.exe` 2.9.9 from the next build, and treat it as a
  bundler change for the Linux release (`deno bundle` comes with the runtime, CLAUDE.md §4.1):
  re-check the Linux bundle. A PROMPIT run on an older Deno prints a warning at start
  (`MIN_DENO`), never a refusal. `deno compile` is not an option: it crashes on this machine (`CLAUDE.md`
  §4.1). Shipping `deno.exe` requires the Deno section of `THIRD_PARTY_NOTICES.md` to match the bundled runtime
  (moved to Deno 2.9.9 / rusty_v8 158.0.0 on 15 December 2026, with Deno's Rust crates regenerated via `cargo-about` 0.9.3
  against `v2.9.9` tag `2dd4b99c`, ICU's `LICENSE` updated verbatim at `2a51536d`, and the remaining 12 C++/LLVM/V8 texts
  verified byte-identical).
- **Install location: per-user, `%LOCALAPPDATA%\PROMPIT`,** never Program Files.
  PROMPIT keeps its state, audit logs, alerts, rollback points and transcripts beside its
  own files, so that folder must be writable. A later PROMPIT change may move those stores
  to a user-data folder. Until this file says otherwise, the install folder IS the data
  folder, and an update must replace program files without deleting the stores beside them
  (`prompit_state.json`, `.prompit_*` folders).

## 3. Starting the server

- **Working directory:** the install folder.
- **Command. [in place]** The launcher's own line, in `prompit.bat`, with three additions:
  `--port`, `--no-open`, and `PROMPIT_LAUNCH_TOKEN` in `--allow-env`:
  ```
  deno.exe run --no-prompt
    --allow-net=127.0.0.1:<P>,127.0.0.1:<P+1>,...,127.0.0.1:<P+16>,127.0.0.1:8080,127.0.0.1:8081,127.0.0.1:8082,127.0.0.1:8083,127.0.0.1:8084
    --allow-read --allow-write --allow-run --allow-env=SystemRoot,PROMPIT_LAUNCH_TOKEN --allow-ffi
    prompit_server.ts --port <P> --no-open
  ```
  - Copy the flags from `prompit.bat` at build time and apply only those three additions;
    do not hand-maintain the rest.
  - `--port P` puts the app on P and previews on P+1..P+16. It refuses any value whose
    range covers 8080 (the engine), 8081 (the audio model, AUD), 8082 (v12.76: the decision
    model's own llama-server, DCN) or 8083 (the embedding model, EMB). `--allow-net` must list
    exactly those ports plus 8080, 8081, 8082, 8083 and 8084 (the audio model's second port,
    used only when another program holds 8081; without it on the line that fallback is refused).
  - `--no-open` stops PROMPIT opening a browser, which the shell must always pass.
  - `--shell-update`, after `--no-open`, only from a shell that does everything in "Self-install (`--shell-update`)"
    (§5). Without it PROMPIT updates as before: it saves the checked installer in Downloads and the operator runs it.
  - Never add flags beyond these, and never pass `--unsigned` or `--accept-new-key`.
    Those are the operator's, typed by hand.
- **A real console with a hidden window. Output never captured. [in place, measured v11.85]**
  - PROMPIT's terminals use Windows ConPTY. It needs the server to own a console that has a
    window, with its standard handles on that console. PROMPIT checks both and refuses to
    open a terminal otherwise.
  - So the shell starts `%SystemRoot%\System32\conhost.exe "<path to deno.exe>" run ...`
    (absolute paths) with the console window HIDDEN: `STARTF_USESHOWWINDOW` with `SW_HIDE`,
    or `-WindowStyle Hidden` from PowerShell.
  - **Do NOT** use `conhost --headless`. It has no window, so terminals are refused (measured:
    "PROMPIT was started without a console window").
  - **Do NOT** use `CREATE_NO_WINDOW` or `DETACHED_PROCESS`, and do NOT pipe or capture
    stdout, stdin or stderr. Each of these breaks the terminals.
  - Measured this way on Windows 11, through the server's real API:
    - a terminal opened and streamed its output;
    - no Windows Terminal window appeared;
    - the console window stayed hidden;
    - stopping the `deno.exe` closed the console with it.
- **The launch token. [in place, v11.85]**
  - The shell generates 32 bytes from the OS secure random source, as **64 lowercase hex
    characters**. It sets them in the environment variable `PROMPIT_LAUNCH_TOKEN` of the
    process it starts, and adds `PROMPIT_LAUNCH_TOKEN` to `--allow-env`
    (`--allow-env=SystemRoot,PROMPIT_LAUNCH_TOKEN`).
  - Set it only in that child's environment, never in the shell's own and never globally.
  - PROMPIT reads it once at start, checks its format and uses it as the session token.
    It deletes it from its own environment before anything is started, so no terminal,
    CLI, engine or sandbox script inherits it (measured: a terminal's `echo
    %PROMPIT_LAUNCH_TOKEN%` came back unexpanded).
  - A malformed value is a refusal to start (exit 1, `PROMPIT_LAUNCH_TOKEN must be exactly
    64 lowercase hex characters`), never a silent fallback. When the token is handed in,
    PROMPIT does not print it.
  - Never put the token on a command line, in a file, or in a log.
  - Without the grant (a plain `prompit.bat` launch) PROMPIT never reads the variable and
    makes its own token as before.
- **Ready check. [in place]** Poll `GET http://127.0.0.1:<P>/api/config` with the header
  `x-prompit-token: <token>` until it answers 200. That route is read-only (GET-purity).
  If the process exits first, show that it failed. The likeliest cause is the port being
  taken; PROMPIT refuses rather than moving to another port. Offer the log folder; do not
  guess at the cause.

## 4. The window

- **Load `http://127.0.0.1:<P>/?t=<token>` once.** Serving the page sets the auth cookie;
  after that the page authenticates by cookie. [in place]
- **Navigation is limited to `http://127.0.0.1:<P>`.** Anything else is refused, or opened
  in the system browser by the shell:
  - a preview port (P+1..P+16), which the header's **▶ Preview** opens (its hover name is
    still "Preview / Run"; the button's word changed in v12.32);
  - a link to an outside site.

  The previews are a separate origin on purpose (the trust model, `CLAUDE.md` §1), so they
  must not be opened inside the app window.
- **Tauri's window-to-Rust bridge (`invoke` commands) is OFF.**
  - No custom commands and an empty capability set.
  - No plugin that exposes the filesystem, shell, HTTP or process control to the page.
  - The page talks to PROMPIT only over `127.0.0.1` with its token, exactly as in a
    browser.
  - A bridge would be a second way into the app that none of PROMPIT's checks cover.
- **Tauri's own file drop is OFF** (`dragDropEnabled: false`). PROMPIT's terminals take
  dropped files through the page's own HTML drop events (v11.84), and Tauri catches drops
  before the page sees them unless this is off.
- **Right-clicks reach the page.** Since v11.95, a right-click on a building in Promport
  opens PROMPIT's own menu to turn it. The page handles the `contextmenu` event itself and
  holds back the webview's menu only over a building. The shell may switch off the
  webview's native menu (WebView2's default context menu, or the dev tools entry) but must
  not stop the event reaching the page: no capture-phase listener that calls
  `stopPropagation`, and no script injected into the page to swallow right-clicks.
- **Icon: PROMPIT's mark. [in place, v11.86; a new drawing since v12.54]** The app, window,
  taskbar and installer icon. Its one source is the SVG in `index.html`'s `<link rel="icon">`:
  render the PNG and ICO sizes from it at build time, and never redraw it by hand, so the icon
  and the page can never disagree. The green is `#1fe86a`, PROMPIT's `--accent`.
  - **Since v12.54 the mark is the face between two square brackets** (the operator's pick of
    five drafts, 12 October 2026: "Use 5, slot"). Until then it was the green I:)T cut from the
    wordmark. The link is still one inline `data:image/svg+xml,` SVG, now in a `0 0 64 64` box
    with a transparent ground, so `iconSvgFromIndex` needs no change and the next build renders
    the new icon by itself. Look at the 16 and 32 px renders once: the drawing was checked at
    those sizes in a browser, not through the Tauri icon tool.
- **Title bar: the icon only, no "PROMPIT" text** (the operator's request, v11.86).
  - Set the native window title to empty. Windows 11's taskbar shows icons only by
    default, so nothing is lost there. Alt-Tab will show no name under the thumbnail.
  - If the name is wanted back in Alt-Tab, that is the operator's call later.
- **PROMPIT's header as the title bar (v12.42, the operator's draft B, 7 October 2026). [PROMPIT side
  in place; the shell side is NOT built]** The operator chose one row: PROMPIT's header drawn where
  the Windows title bar is, the window buttons at its right. PROMPIT now ships that layout; the
  shell turns it on. (This replaces v11.86's "do not build a custom title bar inside PROMPIT's
  page", which was written because it would have meant the shell editing PROMPIT. PROMPIT made the
  change itself, in WR.)
  - **How the shell asks:** load `http://127.0.0.1:<P>/?t=<token>&frame=custom` (with `#opened` as
    today). The page reads `frame=custom` before it takes the query off the address, remembers it
    for the window's session (a reload loads the bare path), and lays the header out as the title
    bar (`html.tb`). Without `frame=custom` (an older shell, a browser, a framed window, Linux
    today) the page shows THE SAME row since v12.43 (the operator: "For the browser, can you just
    copy how the header ... is in desktop?"): the IT mark, 52 px, true black, the same order, only
    without the `#tb-caps` box and without the drag. So a framed window shows its own title bar with
    PROMPIT's title-bar-looking header under it.
  - **What the page then does:** one 52 px row on true black with no line under it: a lead box
    (`.brand`), the mode and view switches on the left; the engine
    chip, STOP, the connection and Preview on the right; then an EMPTY box `#tb-caps`, 144 x 52 px,
    flush with the window's top-right corner, which PROMPIT draws nothing in. Every empty stretch of
    the row carries CSS `app-region: drag` (and `-webkit-app-region: drag`); every control carries
    `no-drag`. Below 1180 px wide the engine's state word and Preview's word fold to icons.
  - **A window open over the page (v12.135):** the dark cover and its blur start under the 52 px row, so the row, and with
    it the `#tb-caps` box the shell's buttons sit over, is never dimmed. The shell draws its buttons as before and needs
    no change. The clear part of the cover still spans the row, so nothing in the header can be pressed while a window
    is open; the shell's own buttons are above the page and still work. A browser (no `html.tb`) keeps the full cover.
  - **The lead box is EMPTY since v12.54 (the operator, 12 October 2026: "put it above guide. Leave its
    current position blank to give way for future Mac three-dot icons").** `<div class="brand">` is still
    the first thing in the row, 60 x 28 px, with nothing drawn in it; the mark moved to the top of the
    rail (`#brandmark` inside `.rail-mark`, 32 px, above GUIDE). For the shell:
    - `.brand` is still a drag stretch (`html.tb header>:not(.brand):not(.grow)` is the `no-drag` rule,
      unchanged), so route 1's question on Linux (`<header>`, `.brand` or `.grow`) stands as written.
    - On Windows and Linux draw nothing there. It is kept for a future macOS window, whose three
      buttons sit at the left; nothing about macOS is built or verified, and its size (60 x 28) is a
      placeholder to be set when that window exists.
    - `#brandmark` is no longer in `<header>`. Anything in the shell that looked for it there (the
      splash builder, a probe) must look in the page as a whole; there is still exactly one.
  - **What the shell must do, and the rule that binds it:**
    - A frameless window (no native title bar), with the three window buttons drawn by the SHELL in
      the `#tb-caps` box: 48 px each, glyphs 10 px. Colours, from PROMPIT's `:root`: row `#000000`,
      glyph `#c9c9d1`, hover background `#222229`, close hover `#f4646d` with its glyph `#1a0407`.
    - **Two themes since v12.45: Void (the colours above, the default) and Neutral (a light grey).**
      In Neutral, from `:root[data-theme="neutral"]` (**v12.46 values**, round 6): row `#b4b4b8`, glyph
      `#121216`, hover box `#97979e`, close hover `#5f0b11` with its glyph `#f6f6f9`. The window's own
      background before the page paints is `#000000` in Void and `#b4b4b8` in Neutral. (v12.45 had
      `#bcbcc0` / `#0c0c10` / `#9f9fa6` / `#5e0b11`; a shell built to those is off by a shade, not
      unreadable. If the way the shell reads the root's attribute can also read the computed custom
      properties `--bg`, `--txt2`, `--raise` and `--danger`, reading them would spare a rebuild at the next
      palette change; that is the desktop session's call, and the bridge stays OFF either way.)
      - **How the shell knows which:** the page's root element carries `data-theme="neutral"` in Neutral
        and no `data-theme` in Void. PROMPIT's server writes it into the page as it serves it, and the
        page changes it at once when the operator switches in SETTINGS, without reloading. Read it
        after each navigation, when the window gains focus, and when the pointer enters `#tb-caps`
        (the shell repaints its buttons then anyway). Before the window shows, `GET /api/prefs`
        (with the launch token) answers `ui.theme`: `"neutral"`, or `"void"` or absent for Void.
        Reading the attribute is the shell reading the page, as route 1 does; the bridge stays OFF.
      - **Until the shell does this, a Neutral window's buttons are drawn in Void's colours**: a glyph
        `#c9c9d1` on the `#b4b4b8` row is nearly invisible. The page cannot fix that; the shell must.
      - **The three moments above are not enough (the operator, 8 October 2026, desktop 0.2.28: "Every time I switch
        themes, the three window buttons always keep the last theme and only adjust when I hover").** Switching in SETTINGS
        changes the attribute at once with no navigation, no change of focus and no pointer over `#tb-caps`, so 0.2.28's
        `read_theme` (`titlebar.rs`: after a page load, on activation, on the pointer entering the buttons) does not run
        until the operator hovers. **Add a fourth moment: read it again while the window is shown, about every 500 ms** (the
        same one-line `ExecuteScript` question; `set_theme` already returns at once when nothing changed, so a poll costs
        one script call and no repaint). Stop polling while the window is minimized or hidden. The page needs no change and
        sends nothing: no bridge, no message channel (both stay OFF); the attribute is what the shell reads, as before.
      - **The poll is still late, and the operator wants it instant (12 October 2026, desktop with the 500 ms poll:
        "When switching between modes, the three window buttons still switch themes late and it's noticeable"; asked to
        choose a faster poll or a signal: "Of course I want instant, that's precisely my point on that issue. Just make sure
        it's safe"). [NOT built; the desktop session's to build and measure; nothing in PROMPIT's page changes]**
        PROMPIT's side is already instant: `applyTheme` sets or removes `data-theme` on the root in the same task as the
        click. What is late is the shell noticing. So the shell needs a SIGNAL that the attribute changed, and then asks
        its usual question at once. The operator's decision covers a signal that meets every rule below; it does not
        cover anything wider.
        - **The rules that bind it (all of them):**
          1. **Shell-only.** The watcher is the shell's own fixed script, injected after each navigation to PROMPIT's
             own origin (`http://127.0.0.1:<P>`) and nowhere else: a `MutationObserver` on `document.documentElement`
             with `attributeFilter: ["data-theme"]`. PROMPIT's page carries no code for it. The script is constant
             text: nothing from the page is spliced into it, it holds no token, reads nothing but that one attribute,
             and leaves no function or property the page could call.
          2. **The signal carries nothing the shell acts on.** Whatever arrives (any string, any size, any shape) means
             only "ask again". The shell then runs the SAME fixed one-line question it runs today and accepts exactly
             two answers: `neutral`, or anything else, which is Void. What arrived is never parsed, evaluated, logged,
             or used as a colour, a path, an address or a command.
          3. **One job.** Its handler schedules a theme re-read and does nothing else. No Tauri command is registered,
             the capability set stays empty, and the `invoke` bridge stays OFF exactly as above.
          4. **Rate-limited.** At most one re-read per frame (about 16 ms), coalesced: a flood costs one script call a
             frame and nothing more.
          5. **The 500 ms poll stays** as the fallback (a reload that lost the watcher, an injection that failed).
             Being right never depends on the signal; only being fast does.
          6. **If it cannot be done with the bridge OFF and no capability, stop and ask the operator.** Do not widen
             anything to get it. The poll keeps the buttons correct meanwhile.
        - **Two ways to carry the signal, neither verified by anyone (candidates, the desktop session picks and measures):**
          - **A, no message channel at all:** the injected watcher changes `document.title` by one invisible step (the
            window's own title stays empty, as it is), and the shell listens to the webview's NATIVE title-changed
            event (WebView2 `DocumentTitleChanged`; WebKitGTK `notify::title`). No page-to-shell message exists; the
            event says only "something changed". Whether the Tauri version in use exposes that event without a plugin
            is not checked.
          - **B, the webview's raw host message:** `chrome.webview.postMessage` on WebView2 and a script message
            handler on WebKitGTK, received by a handler of the shell's own that follows rules 2 to 4. This is a
            page-to-shell channel, which is why rule 2 is absolute. Whether it can be received without Tauri's IPC
            handler seeing it, on each platform, is not checked.
        - **What a bad case could do under these rules:** make the shell re-read one attribute and paint three buttons
          in one of two fixed palettes. Model-written content does not run script in PROMPIT's page (its policy and
          its escaping), and previews are another origin that never loads in this window.
        - **To measure and record here:** the time from the click on Void or Neutral to the buttons' repaint, on Windows
          and on Linux, before and after; which way was used; and that a reload, a minimized window and SETTINGS
          switched ten times quickly all end on the right colours.
    - **The hover box is NOT the whole cell (v12.43, the operator, 7 October 2026: "The box for the
      three window buttons are too large even though the buttons were just normal size. Just make
      that gray box when hovered smaller").** On hover, fill a **36 x 30 px box with 8 px corners**,
      centred in the 48 x 52 cell, in the colours above (close: the same box in `#f4646d`, glyph
      `#1a0407`). The whole 48 x 52 cell stays the click target. The operator saw and approved this
      in PROMPIT's draft, where the page drew stand-in buttons this way.
    - Dragging from the row's empty stretches moves the window and a double-click there maximizes
      it, as the native title bar does: WebView2 honours `app-region` when the host turns non-client
      region support on. Windows 11's snap-layout flyout on the maximize button, if achievable.
    - **Send `frame=custom` only when the buttons and the drag work.** A frameless window whose
      buttons are missing has no visible close.
    - **Tauri's window-to-Rust bridge stays OFF** (above). The page gains no way to move, resize or
      close the window: the shell owns all of that. Whether this can be done with no IPC grant at
      all is the desktop session's to confirm; if it cannot, the choice (a capability grant, even a
      window-only one, or keeping the native title bar) is the OPERATOR's, not either session's.
      Stop and ask.
    - **Linux must look like Windows (the operator, 7 October 2026: "I want them to look identical as
      much as possible ... Just implement it and update the contract so linux session can pick up and
      implement it properly").** A frameless window, PROMPIT's header as the title bar, the same three
      buttons in `#tb-caps` with the same 36 x 30 hover box, drag from the row's empty stretches and
      double-click to maximize. Nothing in PROMPIT's page differs between the two systems.
      - **Why it is not free on Linux:** WebKitGTK does not support `app-region` at all. That CSS is
        Chromium's (WebView2 has it; WebKit unshipped it), so on Linux the drag cannot come from the
        stylesheet the way it does on Windows.
      - **Route 1, try FIRST, the bridge stays OFF:** the shell does it alone. One candidate, NOT
        verified by anyone: the shell watches primary-button presses on the webview inside the top
        52 px band, outside the `#tb-caps` box; it asks the PAGE whether that point is an empty
        stretch (the element there is `<header>`, `.brand` or `.grow`) through WebKitGTK's own
        evaluate-JavaScript call. That is the shell reading the page, not the page calling the shell.
        When it is, the shell starts GTK's window move; a double-click toggles maximize. The buttons are
        drawn by the shell as on Windows. If this proves unreliable (timing, Wayland), say so here
        and take route 2.
      - **Route 2, the FALLBACK, APPROVED by the operator (7 October 2026):** a window-only Tauri
        capability, **Linux only**, for the main window and PROMPIT's own page only. It grants exactly
        four window commands: start dragging, minimize, toggle maximize (plus reading "is maximized"
        for the button's icon), and close. Nothing else: no file, shell, process, other-window or
        app command, and no other plugin. The drag uses Tauri's `data-tauri-drag-region`, which drags
        only when the press lands on an element carrying it, so the header's controls still click.
        The SHELL puts that attribute on `<header>`, `.brand` and `.grow` on Linux. PROMPIT's page
        carries no Tauri code and no such attribute, so a browser and Windows are untouched. Ask
        PROMPIT's session if a different hook is needed. Record the grant here: its file, its exact
        permissions and its platform.
      - **Either route:** send `frame=custom` on Linux only once the drag, double-click and all three
        buttons work. Until then Linux keeps its own title bar, with PROMPIT's same-looking header
        under it. Report what was built and measured in this contract.
- **No remote content, no updater endpoint, no telemetry, no crash reporter** that sends
  anything off the machine (`CLAUDE.md` §0.4). An updater, if ever wanted, is a separate
  decision for the operator. **The rule since 8 December 2026 (the operator's pick, "Windows and Linux"):** PROMPIT itself
  (not the shell) may, on the operator's press after a one-time consent, fetch the release's `SHA256SUMS`,
  `SHA256SUMS.sig` and this system's installer from the repository's own Releases page, through its fetch child
  (`github.com:443`, `release-assets.githubusercontent.com:443`), and check them against the pinned release key. With
  `--shell-update` it keeps the checked installer in `<install>/.prompit_update/installer/`, asks once, and installs it:
  on Windows the shell starts it after PROMPIT closes, on Linux PROMPIT asks through `pkexec` ("Self-install
  (`--shell-update`)", §5). Without the argument it saves the installer in Downloads and the operator runs it. The shell
  downloads nothing, checks no signature and gains no updater plugin.
- **A page that is gone is loaded again (v12.74). [open, the shell's to build]** The operator has seen the
  window go blank after PROMPIT was minimised for a long while, or after it hung, and stay blank (27 October
  2026). The cause is not pinned: no WebView2 crash report and no application error on the Windows VM, which runs
  under RDP with three display adapters. The shell does two things:
  - **When the page's process fails, reload.** On Windows, WebView2's `ProcessFailed` event with kind
    `RenderProcessExited` or `RenderProcessUnresponsive`; on Linux, WebKitGTK's `web-process-terminated`. Reload
    the same address (`http://127.0.0.1:<P>/`; the auth cookie is still set, so no token is needed). Record each
    reload with its reason in the shell's own log.
  - **After the window is restored or shown again, ask the page.** About a second after the restore, evaluate
    `window.prompitAlive && JSON.stringify(window.prompitAlive())` in the page (WebView2's `ExecuteScript`,
    WebKitGTK's evaluate-JavaScript), and again about a second later, each with a 3 s timeout. PROMPIT's page
    answers `{ at, frame, visible }`. Each ask requests one animation frame, which moves `frame` only when the
    page really draws. **Reload** when either ask gets no answer, or when both come back with `visible: true`
    and the same `frame`. An answer of `null` or `undefined` is an older page: leave it alone.
  - This is the shell reading the page, as route 1 above does; the bridge stays OFF, and the page calls nothing.
    A reload loses what the page held in memory (a draft being typed, an unsaved editor buffer); runs continue on
    the server, and the page picks them up again as it does after any reload. So reload only on the conditions
    above, never on a timer.
  - The page also nudges one repaint by itself when it comes back into view (two frames). Whether that alone
    helps is not known; it is not measured.

## 5. Stopping

- **Open question, operator's decision.** Does closing the window stop PROMPIT, or does
  the app stay in the tray so butlers keep working unattended? Until it is decided, closing
  the window stops the server.
- **Stopping cleanly. [pending, design not chosen]** PROMPIT's shutdown handler (it removes
  the state-ownership lock and closes terminals) runs on SIGINT/SIGTERM.
  - A hard kill on Windows skips it. That is survivable: a stale lock is detected and
    cleared, and terminals, engine and sandbox children die with their Job Objects. But it
    is not clean.
  - How the shell asks PROMPIT to stop gracefully is to be designed on the PROMPIT side.
    Do not invent a route for it.
- Whatever it does, the shell must not leave a `deno.exe` running after it says PROMPIT
  has stopped.

### Self-install (`--shell-update`)

Decided by the operator on 8 December 2026 ("Windows and Linux"). Only a shell that does all of this passes
`--shell-update` (§3); without it nothing here applies. The shell downloads nothing and checks no signature: PROMPIT did
both, under the pinned release key. No updater plugin, no new dependency, no network from the shell.

- **The folder.** PROMPIT keeps the checked installer at `<install>/.prompit_update/installer/<file>`, a folder made new
  for each press.
- **The marker.** After the operator's one confirm, and only then, PROMPIT writes
  `<install>/.prompit_update/shell_update.json` in one step (a temporary file, then a rename), then closes as "Close
  PROMPIT now" does. Exactly one of these two shapes, the fields in this order, no others:
  ```
  { "v": 1, "kind": "installer", "file": "<name>", "sha256": "<hex>", "version": "<new>", "from": "<running>", "at": <ms> }
  { "v": 1, "kind": "restart", "version": "<new>", "from": "<running>", "at": <ms> }
  ```
  `installer` is Windows: `file` is `PROMPIT-<N.N[.N]>-setup.exe`, `sha256` its 64 lowercase hex. `restart` is Linux:
  PROMPIT has already installed the `.deb`. `version` and `from` are `vN.N[.N]`; `at` is milliseconds since 1970.

What the shell does (the shell's brief, word for word):

1. **Say it.** Pass `--shell-update` to the server after `--no-open`, on Windows and Linux. Only a shell that does all
   of this file passes it.
2. **When the server ends.** Look for `<install>/.prompit_update/shell_update.json`. Act only when all of this holds;
   otherwise do exactly what the shell does today when the server ends.
   - It parses, `v` is 1, `kind` is `installer` (Windows) or `restart` (Linux).
   - `at` is no more than 120 seconds old.
   - Windows: `file` is a bare name of the form `PROMPIT-<N.N[.N]>-setup.exe`, it is a regular file (no link) at
     `<install>\.prompit_update\installer\<file>`, and its SHA-256 equals `sha256`.

   Leave the marker where it is. PROMPIT reads and removes it at its next start, and reports the result.
3. **Windows: start the installer and leave.**
   - Start `"<install>\.prompit_update\installer\<file>" /P /UPDATE /R` as the shell's own child, **outside the job**
     that holds conhost and deno.exe (the job has no breakaway; a process inside it dies with the shell).
   - Then exit the shell at once and cleanly, with no error window. The installer's own check for a running
     PROMPIT.exe is the fallback, not the plan.
   - The hooks stay as they are (pause the courier's task, end stray deno.exe, retire old files, resume).
   - If the start fails: show nothing new; open PROMPIT again as a normal start would. PROMPIT then says the update was
     not installed and puts the installer in Downloads.
4. **Linux: open again.** PROMPIT has already installed the `.deb` through the system's password box. With a `restart`
   marker: start the installed program again (the new binary at the shell's own path) and exit. `install_linux.rs`
   lays the new files out at that start, as at every start.
5. **Checks for the desktop project's own tests.**
   - No marker, a stale one, a wrong `kind`, a name with a path in it, a link, a wrong hash: the shell behaves as today.
   - The installer's process is not in the job (read back its job membership in a test with a harmless stand-in
     program, never a real installer).
   - The server's command line carries the argument on both systems.

At its next start PROMPIT reads the marker once (after its signature check) and removes it. The running version equal
to `version`: "Updated from <from> to <version>." in UPDATES, and the kept installer is removed. Otherwise: "The update
to <version> was not installed.", and the kept installer is moved to Downloads (never over another file) with the
manual line. A marker of another shape, or older than 7 days, is removed with one audit line and nothing said.

## 6. Platforms

**Windows and Linux ship together** (the operator's decision, 28 September 2026); macOS is not
a target yet.

**What PROMPIT has on Linux**, measured in an Ubuntu 26.04 VM:
- the second wall (bubblewrap) and the whole suite (v12.9);
- the terminal (v12.11);
- the DEPLOY panel's services (v12.12): Gotify and the courier as systemd user services, the
  watchdog as a user timer, and the butler user by a sudo command the operator runs;
- renders, the page check (v12.13): Google Chrome from its `.deb` with its own sandbox on, each
  render in a capped systemd user scope;
- the release archive (v12.14), started signed the way a double-click starts it, with the
  escape battery and the terminal run against it.

The Low-integrity third wall is Windows only by nature, and the start line says so.

### The Linux contract

This is what a Linux build of the shell (for example Tauri's AppImage or `.deb`) must do. It is
the one place to read; each item names the version that set it.

1. **The release it wraps.** PROMPIT's Linux release is `prompit-linux.tar.gz` (v12.14). It
   holds the signed `dist/` under `prompit/`: the bundled `prompit_server.js`, never the `.ts`
   modules, with the five `.sh` files executable. The shell ships that folder byte for byte;
   any change fails the signature, and PROMPIT refuses to start. A package format that drops
   file modes must put `0755` back on the `.sh` files.
2. **The launch line.** Start PROMPIT with `prompit.sh`'s own `deno run` line:
   - loopback `--allow-net` for 8000–8016, 8080, 8081, 8082 (v12.76, the decision model), 8083 (EMB, the embedding model) and 8084 (the audio model's second port) only;
   - `--allow-read --allow-write --allow-run`;
   - `--allow-env=HOME,PATH,TMPDIR,DENO_DIR` plus the token variable;
   - a bare `--allow-ffi`, for the terminal.

   `HOME` and `PATH` are what the engine search reads (v12.10); without them it keeps to the
   old places.
3. **The session.** Start PROMPIT from the operator's own desktop session, and pass its
   environment through unchanged.
   - The terminal reads `$SHELL`, and finds the systemd user manager through
     `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` (v12.11). Without them it still works,
     with the weaker clean-up its log line names; measured in v12.14, a process that left the
     terminal's session then outlives it.
   - DEPLOY's services are systemd user units and need the same session (v12.12).
   - Renders find the manager at `/run/user/<uid>/bus` on their own (v12.13).
   - So does the memory limit of model scripts and page checks (v12.52). With no bus there, a
     run still starts, with no memory limit, and its first line says so with the reason.
4. **What must be on the machine**, outside the shell. A missing one turns its feature off,
   and PROMPIT says which.
   - Deno 2.x: the shell passes its own, or `prompit.sh` finds `~/.deno/bin/deno`.
   - bubblewrap, for the second wall.
   - Google Chrome at `/opt/google/chrome/chrome`, for renders.
   - For an NVIDIA card, llama.cpp's CUDA build together with its cudart download
     (`libcudart.so.12`, `libcublas.so.12`, `libcublasLt.so.12`) beside `llama-server`.
     Without them the engine runs on the CPU; since v12.15 PROMPIT says so and names
     what is missing.
   - `systemd-run` and `systemctl`, for renders, terminals and DEPLOY, and since v12.52 for the
     memory limit of model scripts (without them a run starts and says it has none).
5. **What PROMPIT never does there:** run sudo (the butler user's setup is a command the
   operator runs), download a program, or listen beyond 127.0.0.1. **The rule since 8 December 2026:** in the desktop
   app, on the operator's press, PROMPIT downloads the release's `.deb` and checks it against `SHA256SUMS` signed by the
   pinned release key. With `--shell-update`, after one confirm, it asks through the system's own password box
   (`/usr/bin/pkexec`; PROMPIT never sees the password and never runs sudo) to run one fixed script as root that checks
   the file's SHA-256 again on a root-only copy and installs that copy with `apt-get`; then it closes and the shell opens
   it again ("Self-install (`--shell-update`)", §5). Without the argument, or where that cannot finish (no `pkexec`, the
   password box closed, a failed install), the `.deb` is in `~/Downloads` and the operator closes PROMPIT and runs
   `sudo apt install ./prompit_<N.N.N>_amd64.deb` from that folder.
6. **Not verified:**
   - any of it inside an AppImage, `.deb` or Flatpak of the shell;
   - WebKitGTK in place of Chromium: xterm, Promport's canvas, WebAudio and file drop
     (`LINUX_PLAN.md` §5);
   - other distributions, and aarch64.

### A Steam Deck (SteamOS): asked 14 October 2026, nothing run there

The operator asked how to test the desktop app on a Steam Deck without publishing it. What
follows was read on the PC from the 0.2.37 package and the shell's source. **None of it was run,
on SteamOS or in the Linux VM.**

- The Linux build is a `.deb` only (`tauri.linux.conf.json`, targets `["deb"]`), depending on
  `bubblewrap`, `xdg-utils`, `libwebkit2gtk-4.1-0`, `libgtk-3-0`. SteamOS is not a Debian system,
  so it cannot be installed there as it is.
- The package's `data.tar.gz` holds `usr/bin/prompit`, `usr/lib/PROMPIT/` (62 files; `deno` and
  the `.sh` files at 0755) and a launcher entry with icons. Unpacked into any folder, the shell
  finds its files: Tauri (`tauri-utils` 2.9.3, `resource_dir_from`) tries
  `<the program's folder>/../lib/PROMPIT` first, before `/usr/lib/PROMPIT`. In a home folder that
  place is writable, so `install_linux.rs` runs PROMPIT **in place** there: the copy into
  `~/.local/share/PROMPIT` and its hash check do not run, and PROMPIT's state lands beside its
  files in the unpacked folder. So this tests the app, not the package's install.
- What the program asks the system for (its own needed-library list): `libwebkit2gtk-4.1.so.0`,
  `libjavascriptcoregtk-4.1.so.0`, `libsoup-3.0.so.0`, `libgtk-3.so.0`, `libgdk-3.so.0`,
  `libgdk_pixbuf-2.0.so.0`, `libcairo.so.2`, `libgio-2.0.so.0`, `libgobject-2.0.so.0`,
  `libglib-2.0.so.0`, `libgcc_s.so.1`, `libm.so.6`, `libc.so.6`. Whether SteamOS carries the first
  three is not known; without them the program cannot start.
- The C library it needs (its own symbol-version list): `GLIBC_2.39` at the highest, because it is
  built on Ubuntu 26.04. A system with an older glibc (Debian 12 has 2.36) cannot start it, with
  or without WebKitGTK. The bundled `deno` needs only `GLIBC_2.27`. SteamOS's glibc is not known.
- If it does not, the candidate is an AppImage of the shell, which carries WebKitGTK with it. Not
  built and not approved; item 6 above stands for it.
- **Measured over SSH on a Steam Deck, 3 November 2026:** glibc 2.43, so the C library is not the
  obstacle; WebKitGTK 4.1 is absent, so the desktop app cannot start there. PROMPIT itself runs from the
  signed Linux archive in a browser. Still not built or approved: the AppImage.
- **The Deck handoff is built (v12.93):** the shell's launch line grants `127.0.0.1:8084` too, AUD's fallback when 8081 is held.
  What it changes on a Deck is measured nowhere yet: not run on one.

## 7. Known issues on the PROMPIT side

Things the shell must work around until PROMPIT changes. Each is PROMPIT's to fix, not the
shell's.

- **Scheduled tasks were shared by name across installs. [fixed in v11.91]** Every install
  named its tasks `PROMPIT Gotify`, `PROMPIT courier` and `PROMPIT watchdog`, and counted
  any task of that name as its own. Measured on 24 September 2026 with main and a desktop
  dev build on one machine: the desktop's **start now** ran main's courier task, and the
  desktop courier never started, with no error shown. Since v11.91:
  - A task counts as an install's only when it runs **that install's** launcher, whatever
    it is called. **start now**, **turn off** and the row's green all go by that. A task
    that runs another install's launcher is never started or removed, and the
    start-with-Windows row names it as "another install's task, not counted".
  - A new registration carries the install's own name, `PROMPIT courier 1a2b3c4d`, where
    the eight characters come from the install folder. Its description in Task Scheduler
    names the folder. Main's tasks, registered under the bare names, keep working.
  - **The desktop installer relies on that description [in place since desktop 0.2.10].** Its
    hooks find this install's tasks as root tasks named `PROMPIT ...` whose description ends
    ` for the PROMPIT install at <the install folder>`, compared without case. On an update
    they pause the courier's task, end its `deno.exe` with its `cmd` and `conhost`, replace
    `deno.exe`, and start the task again; on uninstall they pause every such task and leave
    it paused (the desktop's `PROMPIT_REQUESTS.md` item 14). DEPLOY writes `Gotify for the
    PROMPIT install at <folder>` and `The courier for the PROMPIT install at <folder>`
    (`prompit_deploy.ts`). **PROMPIT keeps that wording.** A change to it is a change to this
    contract, told to the shell first: an installer that finds no task leaves the old
    `deno.exe` in place, with no error.
    - **Found 3 October 2026, not fixed:** the Windows watchdog task, registered by
      `deploy/register-watchdog.ps1`, carries NO description, so an uninstall does not pause
      it: it stays enabled and keeps running the install's `deploy\watchdog.ps1` every 5
      minutes. Giving it the same description is a PROMPIT change, not built.
  - Two installs set to the **same** Gotify folder share its task, because it runs the same
    launcher: it is one Gotify server. Turning it off from either turns it off for both.

  What the shell does: nothing. It no longer has to hide or avoid **start now** or
  **start with Windows**; the DEPLOY panel is PROMPIT's page and handles it. Because the
  name comes from the install folder, an update must keep the install in the same folder
  (§2 already requires `%LOCALAPPDATA%\PROMPIT`), or its tasks stop being recognised as its
  own and have to be registered again. One Gotify server serves every install, and each
  install's courier should carry its own Gotify application token.
- **Seals needed the install's own signing key, and a shipped install has no such key.
  [fixed in v11.96]** The library shelf, sealed operator tools and sealed `PROMPIT.md`
  were trusted only when signed with the key the install is pinned to, which on a
  tester's install is the operator's RELEASE key. Since v11.96:
  - A seal is checked against ONE key: the user's own **sealing key** once there is one,
    otherwise the install's signing key, as before.
  - On an install whose signing key is not on the machine and whose key folder was never
    set (a shipped install), the first SEAL asks, and on a yes PROMPIT makes the user's own
    key in `%APPDATA%\PROMPIT\seal\prompit_seal.key`. The key is made by a
    `prompit_sign.ts` child that may write only that folder; the server keeps only its
    fingerprint, in the state file, and never reads the key.
  - It is never made where the operator's own signing key serves, or where a key folder is
    set but not reachable: that would retire the operator's existing seals.
  - DEPLOY's Signed install row on a shipped install reads **Verified release** with no
    button. Its only button used to be **key folder…**, which a tester could do nothing
    with.
  - Measured on a signed scratch copy shaped like a shipped install: SEAL asked, made the
    key, sealed the shelf under it, and the shelf was served, still after a restart.

  What the shell does: nothing, and still never generates or bundles a key. The key lives
  in the user's own profile and belongs to the user, and several installs for one Windows
  account share it. `%APPDATA%` must be the user's real one: the shell must not set or
  override `APPDATA` in PROMPIT's environment.
- **The courier launcher called `deno` from PATH. [fixed in v11.91]** `courier.bat` now
  runs `"%DENO%" run …`, and DEPLOY's courier setup writes into it the path of the
  `deno.exe` PROMPIT itself is running on, which in the shipped app is the one the shell
  ships (§2). So the courier starts on a machine with no `deno` on PATH (measured: the
  launcher with PATH holding only System32 failed before and ran the courier after).
  - The shell must keep `deno.exe` at the same path across updates. The courier's launcher
    holds that path, so moving or renaming it stops the courier.
  - A courier folder set up before v11.91 keeps its old launcher, which calls `deno` from
    PATH. On this machine that still works. The panel has no button that rewrites an
    existing launcher; a folder set up fresh gets the new one.
  - A Deno path holding `%` or `!` cannot be written into a batch file safely, so the
    launcher is left calling `deno` from PATH, and the install's audit line says so.
- **A chat started with no folder open failed the first time. [fixed in v11.98]** Found on
  25 September 2026. The folder PROMPIT keeps those chats in (`Documents\PROMPIT Chats`,
  v11.49) is made on first use. To find it, PROMPIT read the variable `USERPROFILE`, which
  the §3 launch line does not grant (`--allow-env=SystemRoot,PROMPIT_LAUNCH_TOKEN`). Under
  exactly that grant the read threw, the server answered 500, and the page said it "could
  not set that up". A double-clicked `prompit.bat` failed the same way.
  - Since v11.98 PROMPIT reads `USERPROFILE`, and `APPDATA` for the sealing-key folder,
    through a short child process. The child inherits the environment without the server
    holding the grant. Measured under `prompit.bat`'s own line: the first chat with no
    folder open makes the folder and opens it.
  - What the shell does: nothing. The launch line stays as it is. **Do not add
    `USERPROFILE`, `APPDATA` or any other variable to `--allow-env`** (§3: never add flags),
    and do not change them in PROMPIT's environment.
- **The LIBRARY panel could show an out-of-date problem after the shelf changed. [fixed in
  v12.0]** Found 26 September 2026. When PROMPIT sees the shelf's list change, it checks the
  seal again in the background, and a check that started earlier could finish after a later
  one and put its older message back. It affected only the message the panel shows: every
  request for a shelved file re-checks the list, the seal, the pin and the file itself, so
  nothing was ever served that should not have been.
  - Since v12.0 only the most recently started check writes its result, and an older one
    answers with the newest one's. Measured with the sequence that found it: the old message
    came back 25 times in 1000 on v11.99's code and 0 times in 1000 on v12.0's.
  - What the shell does: nothing.
- **A headless-Chrome render sometimes returns nothing within its 20-second budget. [open,
  27 September 2026]** Seen in the suite's REAL render tests on the operator's machine while other
  programs held the GPU at 8–58%. It happened on main and on WR alike, with identical code; the
  same test passed on the next run. The page's requests came back empty, so the render child's
  Chrome did not finish within the budget. Not measured during a real loop run, where the model
  itself holds the GPU, so it is not yet known whether a loop's `render` step times out there too.
  What the shell does: nothing; the fix, if one is needed, is PROMPIT's.
- **A run cut off by closing the window leaves no end line, and its chat turn is lost. [fixed in
  v12.52; found 11 October 2026]** Found in the operator's safety tests on both VMs (desktop
  0.2.32). Closing the window ends the server (§5), so the run never writes its `stop` line: the
  audit shows a `start` and then the next launch. The chat was saved only when a run ended, so that
  turn was gone too; files already written stay, and none was half-written.
  - The fix (v12.52, PROMPIT side only): the chat is saved as each step of a run ends, and at the
    next start PROMPIT gives a run with a start and no end a `stop` line beginning `interrupted:`,
    one `run-interrupted` alert, and a note in that project's chat beginning `CUT OFF:`. It says
    only what is on disk: when the run began, and that no end was recorded. It covers a crash and
    a power cut too, which no clean stop can. Only the PROMPIT that owns the data folder writes
    it, once.
  - Measured on a rig with a hard kill (main v12.51 before, v12.52 after). **Not measured in the
    desktop app**: the shell's own close is expected to look the same to PROMPIT (the process
    ends), and nobody has closed a desktop window on v12.52 yet.
  - What the shell does: nothing. Expect one "Run was cut off" alert after every window closed in
    the middle of a run; that is the record working. §5's clean stop is still to be designed and
    is not part of this.
- **Deno 2.9.7 copies itself into its cache folder as `node_compat_bin\node.exe` (97 MB) when no
  `node` is on the PATH. [fixed in v12.52 for model scripts and for PROMPIT's temp folders; the
  server's own one-time copy stays; found 11 October 2026]** Measured on the operator's PC with 2.9.7: a
  one-line script under the sandbox flags made the copy; with `DENO_DISABLE_NODE_SHIM=1` in the
  environment it did not. A model script's cache folder is its scratch folder, so on the Windows VM:
  - scripts were stopped for "more than 100 MB in .prompit_run" that they never wrote: 157 times
    since 5 October, 23 of them in the safety tests;
  - 19 of 26 leftover `%TEMP%\prompit_low_*` folders hold the same copy (about 1.8 GB), because a
    closed window never runs PROMPIT's own clean-up;
  - `%LOCALAPPDATA%\deno\node_compat_bin\node.exe` is the server's own copy (once, 93 MB).
  - The fix (v12.52, PROMPIT side only): every sandboxed child is started with
    `DENO_DISABLE_NODE_SHIM=1`, so the copy is no longer made in a project's `.prompit_run\.deno`;
    a copy an earlier version left there is removed before the next script runs in that project;
    and when PROMPIT makes its `%TEMP%\prompit_low_<hex>` folder it removes the other folders of
    exactly that name pattern in which nothing has changed for 24 hours. Not seen on the Linux VM.
  - Measured on the Windows VM (a scratch copy, the launcher's own flags): v12.51 made the 97.5 MB
    copy and stopped a script that wrote 5 MB; v12.52 removed the copy, ran that script, and
    still stopped a 140 MB write at 100 MB.
  - Why the shell saw it and a developer's PC did not: the launcher's `--allow-env=SystemRoot,
    PROMPIT_LAUNCH_TOKEN` means the server cannot read PATH, so a sandboxed child gets a PATH with
    no `node` on it. A PC with Node installed and a test run with every variable readable never
    make the copy.
  - What the shell does: nothing. The server's own copy under `%LOCALAPPDATA%\deno` is made once
    and is not touched by this fix; do not add the switch to the server's start line unless this
    file says so. Do not keep anything of the shell's in a folder named `prompit_low_<hex>` in the
    temp folder: PROMPIT now removes stale ones.

## 7a. Performance, measured on 25 September 2026

Measured with the desktop dev build running a 27B model, read-only, on the operator's machine
(a 20 GB NVIDIA card driving one screen, an AMD iGPU driving a second one).
The operator reported the app as laggy and heavier on the CPU than PROMPIT in a browser.

- **The shell costs almost nothing.** The window has no transparency and no effects. The Rust
  side stops polling once the page loads, so a debug build makes no difference to rendering.
  WebView2 runs with Tauri's default flags; nothing turns the GPU off. The window's renderer
  and GPU process each used about 14% of one core, and the window held 107 MB of VRAM (Brave
  held 341 MB).
- **Task Manager counts the engine under "PROMPIT".** llama-server is started by PROMPIT's
  server, which the shell starts, so it sits under `PROMPIT.exe` and its CPU (170% of one
  core while generating) and GPU show on the app's row. With `prompit.bat` the same engine
  sits under a terminal. This is the same work with a different label, not extra work. Say so
  in any performance note shown to users.
- **The lag is the GPU, not the shell.** While a run generates, llama-server keeps the
  NVIDIA card at 100% and 97% of its memory; about 25 other programs draw on the same card. The
  WebView renders on that card too (Windows' default adapter), so it stutters exactly as a
  browser, the Claude app or Windows' own compositor does. The model was not spilling to the
  CPU: 186 MB of its 18 GB was in system memory.
- **Confirmed by the operator's own test.** With the run stopped (the model still loaded, 19.6 GB
  still in VRAM), the app became responsive again. Measured then: the NVIDIA card's utilisation 100% → 9%,
  and the window's share of the 3D engine 30% → 4%. The cause is the GENERATING, not the
  model sitting in memory: the app lags only while a run is producing.
- **Replacing Tauri would not fix it.** WebView2 is the Edge engine; Electron would add its own
  copy of Chromium, more memory, on the same GPU.
- **Two couriers can run at once.** With the desktop's own task registered (v11.91,
  `PROMPIT courier 3727666e`, measured working), a `courier.bat` double-clicked earlier keeps
  running beside the task's copy. Both read the same alerts and share one state file. Once
  start with Windows is on, the launcher is not run by hand.
- **Open, not built:**
  - **[experiment, shell side]** Render the WebView on the iGPU so the NVIDIA card is left to the
    model. Measure it with the per-adapter GPU counters before believing it: it is not yet
    known whether WebView2 follows such a setting, or whether a window on the NVIDIA-driven
    screen gains once every frame has to be copied across adapters.
  - **[done in v11.92, PROMPIT side]** The streaming chat re-rendered the whole message on
    every token. Measured: with THINKING folded a redraw was cheap (0.2–1.5 ms). With it
    OPEN, it cost a median 13.4 ms at 200 KB of reasoning and 33.5 ms at 500 KB (worst 66
    ms), enough to freeze the page. Now it's 1.4 / 1.3 ms (worst 3.8), because the
    reasoning is laid out in finished chunks and only the last one changes. Redraws are
    also paced to about 15 a second. That helps the browser and the desktop app alike; it
    cannot stop the model from filling the GPU while it generates.
  - `incognito(true)` means Chromium keeps no shader cache between launches, so the first
    minutes after a start may hitch while shaders compile. Minor, and the cost of the privacy
    choice; not measured.
  - **[open, 26 September 2026, not reproduced]** The operator reports scrolling that does not
    work and, clarified on 27 September, **buttons that respond late, also with the run finished
    and the machine idle** (so not the generation contention above). Not yet known: which area
    will not scroll.
    - **Measured on 27 September, PROMPIT side:** main's code (the desktop's, v12.3, signed
      manifest) on a scratch copy, at the desktop window's size, in Chromium, before and after
      two scripted Workhorse runs the size of test 1.9.2 (172 steps, ~780 KB of reasoning
      each). After both runs the page held 10,739 elements and 1.6 MB of text. Every click
      (mode, rail, view, Send) cost 0 to 26 ms of script with 0 to 4 ms of input delay; there
      were no long tasks at idle, where the only traffic was two small `BUTLER_STATUS` frames
      every 10 s. A wheel scroll moved the chat as asked. The one cost that grows with the
      transcript is re-laying out the chat on a return from Promport: 2 ms fresh, then 12,
      then 21 ms after the first and second runs, and 40 ms with a THINKING card open.
    - **Nothing in the page holds a scroll**: the only non-passive `wheel` listeners are on the
      Promport canvas (its zoom) and inside a terminal. **Nothing in the shell** delays input:
      no drag region, no injected script, no bridge; the Rust side only watches the server.
    - **So it points at the window's painting, not the page's script.** That is not yet shown
      inside WebView2: the desktop app was not running and was not started. The measurement
      that separates the two is the page's own Event Timing inside the debug build (DevTools
      console): input delay and handler time small with a large time-to-screen, or a frame
      rate far below the screen's, puts it on the window (GPU adapter, compositor, occlusion);
      a large input delay or handler time, with the long frame naming the script, puts it on
      PROMPIT. The machine has two adapters driving two screens (above); whether the lag follows
      the window from one screen to the other is the cheapest test. The shell's iGPU
      experiment above is still the one lever not tried.
  - **PROMPIT-side cost to know (v12.4):** each render of a page now includes one extra
    headless-Chrome shot, the page as opened from disk, about a second each. On a run that
    renders often (test 1.9.1 rendered 29 times) that is about half a minute of CPU and GPU.

## 8. Change log

- **v11.84:** first version. Token handoff pending; stopping to be designed.
- **v11.85:** the token handoff is in place. The console is a hidden ordinary one, not
  `--headless`: measured, a headless console makes PROMPIT refuse terminals.
- **v11.90 (24 September 2026):** §7 added: scheduled-task names collide between installs,
  and the courier launcher needs `deno` on PATH. Both open on the PROMPIT side, with the
  workaround stated. Also in §7: every seal needs the install's own signing key, which a
  shipped install does not have.
- **v11.91 (24 September 2026):** two of §7's issues fixed. Scheduled tasks now belong to
  the install whose launcher they run, and new ones carry the install's own name. The
  courier's launcher runs on PROMPIT's own Deno. The shell's workaround (never offering
  start now or start with Windows) is no longer needed. New requirement: keep `deno.exe`
  and the install folder at the same paths across updates. The seal key question is still
  open.
- **25 September 2026:** §7a added, performance measured. The shell is not the cause of the
  lag; the model saturates the GPU everything draws on, and Task Manager puts the engine
  under the app. Two items open: an iGPU experiment on the shell side, and the chat's
  streaming redraw on the PROMPIT side. Do not run `courier.bat` by hand once start with
  Windows is on.
- **v11.92 (25 September 2026):** the PROMPIT-side item in §7a is done. The streaming redraw
  is paced, and the THINKING card no longer re-lays out all of its text on every token. No
  change for the shell. The iGPU experiment is still open.
- **v11.95 (25 September 2026):** §4 gains one requirement: right-clicks reach the page.
  Promport turns a building from its own right-click menu. The shell may turn off the
  webview's native menu, but must not swallow the event.
- **v11.96 (25 September 2026):** §7's seal-key item is fixed. A shipped install makes the
  user's own sealing key on first SEAL, in `%APPDATA%\PROMPIT\seal`, and DEPLOY shows it
  as a verified release with nothing to press. The shell must not override `APPDATA`.
  Also added to §7 and open: the chat home fails under the shipped launch line's
  environment grant; PROMPIT's to fix, and the shell must not widen the grant.
- **25 September 2026:** §7 gains an open issue: a chat started with no folder open fails the
  first time under the §3 launch line. The fix is planned on the PROMPIT side. The launch
  line does not change, and the shell must not widen `--allow-env` to work around it.
- **v11.98 (25 September 2026):** that issue is fixed. PROMPIT reads the profile and
  `APPDATA` through a child process, so a chat with no folder open works under the §3
  launch line. No change for the shell. Merged to main the same day, so a desktop build taken
  from main after that includes it.
- **v11.99 (25 September 2026):** fixes from the operator's desktop runs of test 1.9 (Gemma 4
  26B) and test 1.9.1 (Qwen 3.5 9B), all inside PROMPIT's own files. The chat reads each loop
  step's reply on its own, so finished blocks stop saying `…writing`. The loop checks the
  completing step's pages before accepting completion, cuts a third rewrite of one file in one
  reply, answers commands in its own notation as malformed instead of counting a strike,
  adopts the model's test while the named PROMPIT-TEST is missing, and asks for the handoff
  with less thinking. No change for the shell: no new file, flag, port or permission.
  **Merged to main on 26 September 2026** and re-signed under the same key (92 files, so the
  manifest's hash that §2 records changes). A desktop build taken from main after that includes
  it. A chat the app saved before v11.99 has no record of where each reply starts, so what it
  already holds still reads the old way; replies from the next run on carry the record.
- **26 September 2026:** §7 cleaned up and extended. The old [open] chat-home item is
  gone; it duplicated the [fixed in v11.98] item below it. New and open on the PROMPIT side:
  the LIBRARY panel can briefly show an out-of-date problem after the shelf changes. Nothing
  served is affected, and the shell does nothing.
- **v12.0 (26 September 2026):** that issue is fixed, in PROMPIT's shelf module only. No change
  for the shell: no new file, flag, port or permission. **Merged to main the same day** and
  re-signed under the same key (92 files; the manifest's hash that §2 records changes), so a
  desktop build taken from main after that includes it. The version number follows PROMPIT's
  own rule (v10.99 was followed by v11.0), not the size of the change.
- **v12.1 (26 September 2026):** page only. Expanding a THINKING card now takes the reader to
  its last line: the card keeps its full length and the chat (or TRANSCRIPTS) scrolls so the
  card's end is in view; collapsing is unchanged. No change for the shell. It relies only on the
  webview scrolling an element, which WebView2 does; it has not been checked inside the desktop
  app itself. **Merged to main the same day** and re-signed under the same key (92 files; the
  manifest's hash that §2 records changes).
- **v12.2 (26 September 2026):** the Workhorse and butler loop only.
  When a run's test passes, PROMPIT keeps the files as they were in the project's own
  `.prompit_run/last-green/`; a later failure is told to the model as a regression, and the
  review pass states the test's verdict first. A copy, move or delete now re-runs the test,
  as a write does. No change for the shell: no new file in the signed set, flag, port,
  permission or environment variable. The copies are written by the same sandboxed writer as
  every model write, inside the project folder the user chose. **Merged to main the same day**
  and re-signed under the same key (92 files; the manifest's hash that §2 records changes), so a
  desktop build taken from main after that includes it. Not yet checked inside the desktop app.
- **v12.3 (26 September 2026):** the loop only, two changes from the desktop debug build's test 1.9
  run. (1) A v12.2 bug: the kept passing files held only the test when the other files were
  written before any test existed; every write, patch, move and copy is now recorded as it lands.
  (2) A handoff reply is stopped when it can't become a note: at its first action (a `read`,
  `file:`, patch or native tool call), at a repeated-reasoning loop, or at the step clock. PROMPIT
  then writes the note itself, and the operator sees `● handoff stopped: …`. On that run 5 of 11
  handoff replies were actions, one streamed for about 3 minutes. No change for the shell: no new
  file in the signed set, flag, port, permission or environment variable. **Merged to main the same
  day** and re-signed under the same key (92 files; the manifest's hash that §2 records changes), so
  a desktop build taken from main after that includes it. Not yet checked inside the desktop app.
- **v12.4 (26 September 2026):** from the operator's desktop runs of tests
  1.9, 1.9.1 and 1.9.2. The loop cuts a reply that sends the same action block a third time; the
  tool-tag note says "nothing ran" only when nothing ran; a verb fence with its path on the next
  line is reported instead of lost; each page render also runs once as opened from disk and names
  what a double-click would refuse (about a second more per render); the chat shows `copy replace`
  as an action and folds echoed `[BUDGET …]` lines; picking another model starts VISION at off.
  No change for the shell: no new file in the signed set, flag, port, permission or environment
  variable. **Merged to main on 27 September** and re-signed under the same key (92 files; the
  manifest's hash that §2 records changes), so a desktop build taken from main after that includes
  it. Not yet checked inside the desktop app. The desktop's scrolling and late-button report stays
  open in §7a: measured on PROMPIT's side on 27 September and not reproduced there; the operator
  will reproduce it in the desktop.
- **v12.5 (27 September 2026):** from the desktop runs of tests 1.9
  (Gemma 4) and 1.9.1 (Qwen 3.5 9B) on v12.4. A step cut in its reply now gets full thinking next
  (it got none, and 57% of such steps were cut again); a read-type path that names nothing is
  refused and recorded as `malformed-path` at info level instead of counting toward containment;
  a three-line read, a ranged quoted hunk and `deno run x.js` in a sandbox block do what was meant,
  through the same guards; a render broken from disk says BROKEN and gives the pattern that works
  both ways; the Workhorse protocol is down from 8,948 to about 4,100 characters under a tested cap
  of 2,000 tokens. No change for the shell: no new file in the signed set, flag, port, permission or
  environment variable. **For the desktop's courier:** it gains the `malformed-path` kind; a courier
  installed before v12.5 calls it "a kind this courier does not know yet" until reinstalled.
  **Merged to main on 27 September** and re-signed under the same key (92 files; the manifest's hash
  that §2 records changes), so a desktop build taken from main after that includes it, and its
  courier needs reinstalling from DEPLOY to name the new kind. Not yet checked inside the desktop app.
- **v12.6 (27 September 2026):** butler connectors, phase 1. A butler can ask to
  post to Discord (a message, always approved in OUTBOX, or a note to the operator's own channel,
  auto-sent under a daily cap and never with a link) through the courier. What it means for the shell:
  - **One new file in the signed set: `courier/discord.ts`** (93 files). The shell's
    copy step takes the signed manifest's list, so it arrives without a change there; `verify .`
    fails on a copy that lacks it.
  - **No new server flag, port, permission or environment variable.** PROMPIT's own process
    reaches nothing new. The one new network destination is `discord.com:443`, and only the
    COURIER may reach it, only after the operator switches Discord on in DEPLOY: its `courier.bat`
    run line is now GENERATED by PROMPIT from the Connectors settings (with nothing on, it is
    byte-for-byte the line the courier ships). The shell must not write that line itself. A line
    edited by hand is left alone and shown, never overwritten.
  - **Two new files in the courier's folder**, beside `courier.json`: `connectors.json` (written
    by PROMPIT, no secret) and `courier.status.json` (written by the courier, names and counts,
    never an address). Both belong to that folder, outside the install; an update leaves them.
    Webhook addresses go in `courier.json` under `discord_webhooks`, pasted by the operator.
    PROMPIT still never reads that file.
  - **A new optional field in `prompit_state.json`, `connectors`.** It is written only once the
    operator saves Connectors. A state file without it reads exactly as before.
  - **The desktop's courier needs reinstalling from DEPLOY** to gain Discord, before Discord is
    switched on. A courier older than v12.6 posts nothing to Discord. Where it has a MAIL route
    for the same project, its mail pass files an approved Discord request under `outbox/failed/`
    as `kind "message" is not deliverable` (read from main's `courier/outbox.ts`, not run). It
    leaves a pending note alone. Nothing is sent either way.
  **Merged to main on 27 September** and re-signed under the same key (93 files; the manifest's hash
  that §2 records changes), so a desktop build taken from main after that includes it. Not yet checked
  inside the desktop app. The real Discord is not verified: tests and the live rig used a local fake
  webhook, with the courier's pass run under the exact permission line PROMPIT generated.
- **v12.7 (27 September 2026):** vision encoders are known by their GGUF header
  (`general.type = "mmproj"`), whatever the file is called. Each encoder in VISION says whether its
  width fits the model, read from both headers. The header reader also takes only the architecture's
  own keys, so a model that carries its vision tower inside is no longer sized as the tower. No change
  for the shell: no new file in the signed set, flag, port, permission or environment variable.
  `/api/llama/models` gains two fields per model (`n_embd`, `mmproj_fit`), and the shell reads none
  of them. The models listing now reads each GGUF's header once, cached by path, size and mtime.
  That is a bounded read of at most 16 MB per file, done by the same reader the VRAM fit already
  used. **Merged to main on 27 September, together with v12.8** (see below).
- **v12.8 (27 September 2026):** the Discord setup becomes a step list, with one
  line per destination and a **send test** button, and DEPLOY shows the Gotify and Discord logos.
  What it means for the shell:
  - **Two new files in the signed set**, IF_PRESENT: `prompit_logo_discord.svg` and
    `prompit_logo_gotify.svg` (95 files). They are the owners' files, byte for byte,
    pinned by hash. The shell's copy step takes the manifest's list; it must copy them unaltered,
    because Discord's brand rules forbid changing its file. They are served UNGATED, like the
    stylesheet, at `/prompit_logo_*.svg`, each with its own `content-security-policy:
    default-src 'none'; style-src 'unsafe-inline'`.
  - **The courier's folder may hold `discord-test.json`** for a moment. PROMPIT writes it (a
    nickname, a time and an id, no text) and the courier removes it before posting its fixed test
    line. The desktop's courier needs **reinstalling from DEPLOY** to learn tests; an old courier
    leaves the file alone.
  - **The generated run line gains `discord.com:443` whenever Discord is on with a destination
    named**, no longer only once a project is ticked, so a test can reach Discord. With Discord off
    the line is still byte for byte the shipped one.
  - **One new route**, POST `/api/deploy/connectors/test`, behind the token. DEPLOY can open one
    more page in the operator's own browser, Discord's webhook guide, through the existing
    `url:` path. PROMPIT itself fetches nothing new.
  - **The palette rule gains its second, file-confined exemption**: Discord's white, in its own
    file only (CLAUDE.md §0.7). No token changes.
  **Merged to main on 27 September with v12.7**, re-signed under the same key: **95 files**, up
  from 93. The manifest's hash that §2 records changes, so a desktop build taken from main after
  that includes both versions. Its courier needs **reinstalling from DEPLOY** before the test
  button works. Not yet checked inside the desktop app; the real Discord is not verified.
  - On main, the full suite ran three times. Two runs had one REAL (headless Chrome) render test
    time out at 20 s, a different test each time: the page's requests came back empty. The third
    run passed 753 / 0.
  - Alone, those tests passed and failed in turn, on main and on WR alike, with identical code,
    while other programs held the GPU at 8–58%.
  - v12.7 and v12.8 do not touch the render path. This is recorded as a failure under load, not
    as a pass, and is open (§7).
- **v12.9 (27 September 2026), merged to main on 27 September:** fixes from the first run on
  Linux (Ubuntu 26.04 VM, register §4.6cy and §4.6cz). Main verifies OK, 95 files, key
  d7b6-88d9; on main the suite ran 758 / 0 and the courier 41 / 0.
  - **One change the Windows desktop will see:** a path starting with `/` that names something
    really existing OUTSIDE the project, with nothing of that name inside it, is now refused and
    counted as a boundary reach, on Windows too (`\Windows\win.ini` is taken on the project's
    drive). `/src/app.js` meaning the project's own `src/` is unchanged, and a read taken that
    way now says so.
  - The rest is Linux-only: the bubblewrap wall puts back a read root or working folder that
    its private `/tmp` hides; the import gate refuses a script its analysis could not read; a
    Linux memory runaway is named; a folder is no longer mistaken for a hard link; and the start
    line says what the Linux wall does and does not cap.
  - No change for the shell: no new file in the signed set, flag, port, permission or
    environment variable. Measured on Linux in the VM: suite 746 / 0, and the escape battery
    refused and counted the absolute-path read. Not checked inside the desktop app.
- **v12.10 (27 September 2026), merged to main on 27 September:** llama-server and the models
  folder are found where the operator put them, when no path is set (register §4.6da). Main
  verifies OK, 95 files, key d7b6-88d9; on main the suite ran 760 / 0 and the courier 41 / 0.
  - **What the Windows desktop will see:** with no llama-server path set and none directly in
    `C:\llama.cpp`, PROMPIT now also looks up to three folders inside `C:\llama.cpp` (a release
    zip unpacked into its own subfolder). The newest build number wins. A llama-server inside a
    registered project is never picked. The Windows models default (`C:\Models`) is unchanged.
    The not-found message no longer claims a PATH search on Windows, which it never did.
  - **For a Linux desktop build, later:** off Windows the search also reads `HOME` (for
    `~/llama.cpp`, `~/Models`, `~/models`) and `PATH`. `prompit.sh` grants both. A shell that
    starts PROMPIT on Linux must grant `--allow-env=HOME,PATH` as `prompit.sh` does, or the search
    quietly keeps to the old places.
  - `prompit.sh` now runs `~/.deno/bin/deno` when `deno` is not on PATH (a file manager's
    double-click). The shell passes its own Deno and is unaffected.
  - No new file in the signed set, flag, port or permission for the Windows shell. Not checked
    inside the desktop app.
- **v12.11 (28 September 2026), merged to main on 28 September:** batches 1 and 2 of the Linux release work
  (register §4.6db).
  - **What the Windows desktop will see:** where terminals cannot start (no console window,
    `--allow-ffi` missing, a Windows older than 1809), the CLI panel says so with the reason
    as soon as it opens, and + NEW is dimmed; pressing it repeats the reason instead of opening
    the dialog. Measured in a Windows rig started with `prompit.bat`'s flags and no console.
    Nothing else changes on Windows: `--prio 2` is still passed there.
  - **Linux:** the terminal works (a libc pseudo terminal; a systemd user scope per terminal
    when one answers). `prompit.sh` gains a bare `--allow-ffi`; see §6 for what a Linux shell
    must pass. `--prio 2` is no longer passed to llama-server off Windows.
  - No new file in the signed set, port or permission for the Windows shell. Not checked inside
    the desktop app.
- **v12.12 (28 September 2026), merged to main on 28 September:** batch 4, DEPLOY on Linux (register §4.6dc).
  - **What the Windows desktop will see:** nothing changes on Windows. The signed set grows by five
    files the Windows shell ships but never runs: the new server module `prompit_deploylinux.ts`
    (imported everywhere, used only off Windows), `courier/courier.sh`, `deploy/watchdog.sh`,
    `deploy/setup-butler-user.sh` and `deploy/run-as-butler.sh`. A Windows build that leaves the
    `.sh` files out still verifies: files under `courier/` and `deploy/` are signed where present.
    The status the DEPLOY panel reads gains `os` and `launchers`.
  - **For a Linux shell:** DEPLOY's services are systemd USER units. PROMPIT must run in the
    operator's own session (the §6 environment: `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`)
    for "start at login" and the watchdog to work; without it those rows report that systemd
    could not be read and change nothing. PROMPIT never runs sudo: the butler user's setup is a
    command the operator runs.
- **v12.13 (28 September 2026), merged to main on 28 September:** batch 3, renders on Linux (register §4.6dd).
  - **What the Windows desktop will see:** nothing. No new file, port or permission. The
    render's command line, walls and start-line note on Windows are unchanged, and the Windows
    suite's REAL render tests pass as before.
  - **For a Linux shell:** renders need Google Chrome at `/opt/google/chrome/chrome` (Google's
    `.deb`) and `/usr/bin/systemd-run`. They also need the operator's systemd user manager,
    which PROMPIT finds at `/run/user/<uid>/bus` (the uid comes from `id -u`, not from the
    environment). That bus exists while the operator is logged in. Chrome itself starts with
    the two bus variables removed again. A package that hides Chrome, `systemd-run` or that bus
    from PROMPIT turns renders off, and the start line says why. Not checked inside any
    package or the desktop app.
- **v12.14 (28 September 2026), merged to main on 28 September:** batch 5a–c, the release (register §4.6de).
  - **What the Windows desktop will see:** nothing at run time. The packager now copies
    `prompit_pagecheck.js`. A `dist/` built before v12.14 lacked it, and because the signature
    requires it, that `dist/` could not even be signed. So if the shell ever packs from the
    packager's `dist/`, only one built at v12.14 or later will work. The packaged `prompit.bat`
    is unchanged.
  - **For a Linux shell:** §6 is now the one Linux contract, including the release archive
    (`prompit_package.ts linux-archive`, from a signed `dist/`).
  - **The merge:** v12.11 to v12.14 were merged together. Main verifies OK: 100 files (the
    five new ones are the Linux module and the four `.sh` scripts), key d7b6-88d9, pin
    unchanged. On main, the suite ran 770 / 0 (9 Linux-only ignored) and the courier 41 / 0.
    The couriers' code did not change, so neither installed courier needs reinstalling. The
    desktop build has not been updated from main here; that is the desktop session's step.
- **v12.15 (29 September 2026), merged to main on 29 September:** found in the Linux GPU pass (register
  §4.6df).
  - **What the Windows desktop will see:**
    - **The fit line uses the installed llama.cpp's own figures.** PROMPIT now runs
      `llama-fit-params.exe` (beside `llama-server.exe`), about a second per new setting,
      and the line starts with `llama.cpp:`. On the operator's Windows models the old
      arithmetic was 1.2 to 3.2 times too high (Gemma 4 26B at 32k: 44.6 GB against
      14.1 GB); on Gemma 4 12B in the VM, 7 times.
    - **With a model loaded,** the fit line and the model picker count the engine's own
      memory as free for the next model.
    - **Starting waits for the model to load** (up to 10 minutes), and the context,
      tool-calling and thinking detection now come from the loaded engine. Before this,
      builds that answer "Loading model" left all three empty for as long as the engine
      ran.
    - **A new status field, `gpuWarning`:** when the NVIDIA driver reports a card and
      llama-server lists no GPU, it says why, and a NOTICE says it at start.
  - **For the shell:** `llama-fit-params` and `llama-server --list-devices` are two more
    short-lived children of PROMPIT's server, run with the engine's environment
    (credentials blanked), a timeout and no input. No new port, file in the signed set,
    or permission. Not checked inside the desktop app.
- **v12.16 (29 September 2026), merged to main on 29 September:** the load mode and the prompt cache
  (register §4.6dg).
  - **What the Windows desktop will see:**
    - **The MMAP control is now "load"**, with auto / up front / mmap / direct I/O. "auto",
      the default and what a saved "off" becomes, passes exactly what PROMPIT passed
      before, so nothing changes unless the operator chooses. (On current builds "off"
      had been doing nothing: they replaced `--no-mmap` with `--load-mode`.)
    - **On a machine under 30 GB of RAM**, llama-server's host prompt cache is limited to
      a quarter of it (`--cache-ram`). A PC sold as 32 GB reads a little under that, so
      nothing is passed there.
    - **A new status field, `cacheRamMib`.**
  - **For the shell:** PROMPIT reads the machine's RAM through one more kernel32 call
    (`GlobalMemoryStatusEx`) in the same FFI module and under the same bare
    `--allow-ffi`. On Linux it runs `cat /proc/meminfo`, since Deno refuses that file
    without `--allow-all`. No new permission, port or file. Not checked inside the
    desktop app.
  - **The merge (v12.15 and v12.16 together):** main verifies OK, 100 files, key
    d7b6-88d9, pin unchanged; the signed set's file list is unchanged, and 8 of its files
    changed. On main, the suite ran 781 / 0 (10 Linux-only ignored) and the courier
    41 / 0. The couriers' code did not change. **For the desktop version bump:** the
    shell ships these server and page files unchanged, and nothing in the shell's launch
    line, ports or permissions changes. The desktop's own page, from before v12.16, sends
    the load setting as `mmap`, and it is read by the same rule until that page is
    updated. The shell's copy of PROMPIT needs the new files for the fit line, the
    readiness wait, the GPU warning, the load modes and the prompt-cache limit.
- **v12.17 (29 September 2026), merged to main on 29 September:** a forgotten folder keeps no mode
  (register §4.6dh). The operator reported it on both the Windows and the Linux desktop builds.
  - **What the desktop will see, on Windows and Linux alike:**
    - A folder forgotten while filed as Chat, then opened again from Workhorse (or any other
      mode's list), now opens in that mode, not the old one.
    - A folder opened for the first time is listed only under the mode it was opened from,
      no longer under Chat as well.
    - Forget now also clears the folder's stored settings (its mode, lists, provider, trust
      and loop budget), as it already cleared the chat, the sessions, the butler and the
      rollback store.
  - **For the shell:** one server file (`prompit_projects.ts`) and two page files
    (`prompit_ui_history.js`, `prompit_ui_wire.js`) change. No new file, port or
    permission. The fix is in the server and the page, so the desktop builds pick it up
    from the files, with no change to the shell itself.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed
    set's file list is unchanged, and 3 of its files changed (`prompit_projects.ts`,
    `prompit_ui_history.js`, `prompit_ui_wire.js`). On main, the suite ran 784 / 0 (10
    Linux-only ignored) and the courier 41 / 0. The couriers' code did not change. **For the
    desktop version bump (Windows and Linux):** the shell ships these three files unchanged,
    and nothing in the shell's launch line, ports or permissions changes. Not checked inside
    either desktop build.
- **v12.18 (29 September 2026), merged to main on 29 September:** skills as cards, rename and
  SAVE (the operator's request; register §4.6di).
  - **What the desktop will see:** in SKILLS, each skill is a card like a RECENT folder, with
    the SKILLS rail icon. A ✎ on each card renames the skill, and a **Save** button sits beside
    Delete. Saving as you type stays. Skill names Windows reserves (CON, NUL, COM1…) are
    refused on Windows.
  - **For the shell:** a new route, `POST /api/skills/rename`, behind the token like every
    `/api` route; the page calls it. Files that change: `prompit_skills.ts`, `prompit_api.ts`,
    `prompit_http.ts`, `prompit_ui_docs.js`, `index.html`, `prompit.css`. No new file, port,
    permission or network destination.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and those 6 files changed. On main the suite ran 792 / 1 (11
    Linux-only ignored): the one failure is the known REAL-render timeout, 2 / 2 alone. The
    courier ran 41 / 0, and its code did not change. The Linux suite ran on 30 September on
    the rebuilt Linux VM: 792 / 0 (12 Windows-only ignored), courier 41 / 0.
- **v12.19 (30 September 2026), merged to main on 30 September:** the ENGINE line under LOOP
  METRICS (the operator's request; register §4.6dj).
  - **What the desktop will see:** when a Workhorse or butler task ends, the green LOOP
    METRICS note has a second line, `ENGINE: llama.cpp · <model> · context 32k · GPU layers
    99 · flash attention on · KV f16 · load direct I/O · thinking high · …`. It is taken when
    the run starts, and the KV and load parts are what the engine was actually launched with.
    The project's audit log gains an `engine` line at each run's start, and the exported
    chat's settings table gains a Load row. Nothing is sent to the model, and no endpoint
    address or key is shown.
  - **For the shell:** files that change: `prompit_engine.ts`, `prompit_chats.ts`,
    `prompit_run.ts`, `prompit_loop.ts`, `prompit_api.ts`. No page file, route, port,
    permission or network destination changes.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and those 5 files changed. On main the suite ran 799 / 0 (11
    Linux-only ignored) and the courier 41 / 0; on the Linux VM 798 / 0 (12 Windows-only
    ignored). **For the desktop version bump (Windows and Linux):** the shell ships these
    files unchanged; nothing in its launch line, ports or permissions changes. Not checked
    inside either desktop build, and no real loop run has printed the line yet. (A repeat of
    that sentence stood here; removed at v12.20.)
  - **Found on the operator's Windows VM, not a PROMPIT change:** the desktop app failed to
    load Qwen3.8-27B-UD-Q4_K_XL (16.4 GB) on the 20 GB card at 24k and 32k context: CUDA out of
    memory at the KV cache. PROMPIT had recorded 19,619 MiB free, and llama-fit-params' own
    estimate (17,908 MiB at 24k) said it fits, so either the real use on Windows ran more than
    1.7 GB over the estimate or the card held less than recorded when it loaded. Not explained.
    (Corrected at v12.20: a copy of the 13.3 GB IQ4_XS of the same model was STARTED, froze the
    VM at about 3.4 GB and was stopped; the partial file is still in `C:\Models` there. Models
    are downloaded inside the VMs by the operator, never copied.)
- **v12.20 (30 September 2026), merged to main on 30 September:** two messages to the model in
  Workhorse and butler loops change (the operator's go, 30 September; register §4.6dk). Merged
  after the live before/after on the Linux VM (three runs a side) was shown to the operator.
  - **What the desktop will see:** when a test that passed fails again, the model is still
    told what changed and where the kept copies are, but it is no longer handed a ready-made
    `copy replace` block or told the passing version is the place to start. When the test
    file itself changed since the pass, the note does not call it a regression, and the audit
    line `regression` ends *; the test itself changed since*. Halfway through a cycle with
    nothing written, the model is no longer told; the audit's `barren-early` line and the
    operator's line *half this cycle is gone and nothing is on disk yet* stay.
  - **For the shell:** one file changes, `prompit_loop.ts`. No page file, route, port,
    permission, guard or network destination changes.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and only `prompit_loop.ts` changed. On main the suite ran 801 / 0 (11
    Linux-only ignored) and the courier 41 / 0. **For the desktop version bump (Windows and
    Linux):** the shell ships the file unchanged; nothing in its launch line, ports or
    permissions changes. Not checked inside either desktop build.
- **v12.21 (30 September 2026), merged to main on 30 September:** a ` ```file ` block with its
  path on the next line is written (the operator's yes, 30 September; register §4.6dl).
  - **What the desktop will see:** a reply that writes ` ```file `, then a plain relative path
    on the next line, then content, is written as ` ```file:<path> ` is, under the same guards,
    and the chat draws it as a write card instead of *not run (the path goes on the fence line)*.
    An empty block, a line that is not plainly a path, and ` ```patch ` / ` ```continue ` in that
    form are still refused. The audit gains a `next-line-path` line for each one taken. Chats
    saved before v12.21 draw such blocks as writes, though they were not written then.
  - **For the shell:** files that change: `prompit_actions.ts`, `prompit_loop.ts`,
    `prompit_server.ts` (two names added to the export list the suite imports), and the page
    file `prompit_ui_chat.js`. No route, port, permission or network destination changes; no
    guard changes.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and those 4 signed files changed. On main the suite ran 806 / 0 (11
    Linux-only ignored) and the courier 41 / 0; on the Linux VM 805 / 0 (12 Windows-only
    ignored). **For the desktop version bump (Windows and Linux):** the shell ships these files
    unchanged; nothing in its launch line, ports or permissions changes. Not checked inside
    either desktop build.
- **v12.22 (30 September 2026), merged to main on 1 October with v12.23:** the version in SETTINGS (the operator's
  request; register §4.6dm).
  - **What the desktop will see:** SETTINGS opens with a VERSION line, e.g. *PROMPIT v12.22 ·
    build 81799ab2061e · signed, key … · Deno 2.9.7 · windows x86_64*. The **build** is the first
    12 hex of the SHA-256 of `prompit_manifest.json` as it was when the server started, which is
    the **same number the shell records** as `manifest_sha256` in `desktop_install.json` (checked
    on the Ubuntu install: the recorded hash equals the file's). The shell's own version (0.2.3)
    is not known to PROMPIT; the shell can show it in its own menu, or pass it in later (a
    launch-line change, not made).
  - **For the shell:** `GET /api/config` gains `version`, `build`, `integrity`, `key`, `deno`
    and `os`; `app_port`, `preview_port_base` and `preview_port_count` are unchanged, so the
    ready check is unaffected. Files that change: `prompit_config.ts`, `prompit_projects.ts`,
    `prompit_server.ts`, `prompit_ui_init.js`, `index.html`. No route, port, permission or
    network destination changes.
  - **Also in this version, documentation only:** the Deno section of `THIRD_PARTY_NOTICES.md`
    is a DRAFT now (see §2); the release blocker stays open.
- **v12.23 (1 October 2026), merged to main on 1 October with v12.22:** DEPLOY's buttons below Gotify did nothing in
  the Windows VM's desktop 0.2.3 (the operator's report; register §4.6dn). **A PROMPIT defect,
  not the shell's:** DEPLOY ran every launch (Gotify's and the courier's `start`, Notepad for
  courier.json, the browser for a download page, Explorer) with its output captured, and the
  launched program held that pipe for as long as it ran, so the press never answered, and the
  panel's one-press-at-a-time lock kept every other DEPLOY button waiting. Measured on the VM
  with the same press on a fake courier: the old code had not answered after 60 s, the new one
  answered in 0.0 s.
  - **What the desktop will see:** those presses answer at once; a DEPLOY press that has not
    answered after 3 minutes frees the panel with a message. The shell's own `on_new_window`
    (Gotify's "open web page" is a `window.open` to `http://localhost:<port>`, sent to the
    default browser) was read and is correct; that button simply never appeared while the panel
    was stuck.
  - **For the shell:** files that change: `prompit_deploy.ts`, `prompit_deploylinux.ts`,
    `prompit_config.ts` (the version), `prompit_ui_workspace.js`, and `prompit_doctor.ts` (`MIN_DENO`
    2.9.7, see §2). No route, port, permission or network destination changes.
  - **The merge (v12.22 and v12.23 together):** main verifies OK, 100 files, key d7b6-88d9, pin
    unchanged; the signed set's file list is unchanged and 9 of its files changed (`prompit_server.ts`,
    `prompit_config.ts`, `prompit_deploy.ts`, `prompit_deploylinux.ts`, `prompit_projects.ts`,
    `prompit_doctor.ts`, `index.html`, `prompit_ui_workspace.js`, `prompit_ui_init.js`). On main the
    suite ran 814 / 0 (12 ignored: 11 Linux-only and the Linux launch test) and the courier 41 / 0.
    **For the desktop version bump (Windows and Linux):** ship these files unchanged, and ship
    `deno.exe` 2.9.7. Not checked inside either desktop build.
- **v12.24 (1 October 2026), merged to main on 1 October:** the engine tells the truth about loading, from
  the operator's 27B on the Windows VM (register §4.6do).
  - **What the desktop will see:** a load whose context does not fit stops after one attempt, not
    five (llama.cpp build 11146's wording is now recognised), with the refused size and what to
    change. A request that runs the system out of memory (*"bad allocation"*) stops the same way
    and says why: on Windows everything on the graphics card is also counted against RAM plus the
    page file. Measured on the VM: private memory followed the card (1.7 / 10.1 / 17.5 GB at 0 / 32
    / 99 layers), and 17.5 GB on the card left under 200 MB of the VM's limit. The estimate line
    under the model picker says *"too tight on Windows"* or *"this will NOT load"* where it used to
    say "fits" or "still works". An elevated PROMPIT's Workhorse refusal names the administrator
    start.
  - **Crash recovery changes in three narrow cases, nowhere else:** a context that does not fit
    stops after 1 attempt (was 5, measured failing identically); after a request's "bad
    allocation" the engine is not restarted automatically (lifted if it answers a request
    afterwards); a Workhorse run whose engine PROMPIT gave up on ends in seconds instead of
    waiting 2 minutes. Ordinary crashes restart as before. Crash log, alerts and the loop's
    audit lines are unchanged.
  - **For the shell:** files that change: `prompit_engine.ts`, `prompit_sandbox.ts`,
    `prompit_stream.ts`, `prompit_loop.ts`, `prompit_ui_engine.js`, `prompit_config.ts` (the
    version). One new child process: loop
    mode's self-test, only when the Low-integrity probe fails on Windows, runs `whoami /groups`
    (5 s cap, no stdin, stderr dropped). No route, port, permission or network destination
    changes. **The desktop's own machine requirement:** a Windows user who runs a large model
    fully on the card needs RAM + page file above what the card holds, plus the system's own use.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and 6 of its files changed (`prompit_config.ts`, `prompit_engine.ts`,
    `prompit_loop.ts`, `prompit_sandbox.ts`, `prompit_stream.ts`, `prompit_ui_engine.js`). On main
    the suite ran 826 / 0 (12 ignored) and the courier 41 / 0. **For the desktop version bump
    (Windows and Linux):** ship these files unchanged, with `deno.exe` 2.9.7. Not checked inside
    either desktop build.
- **v12.25 (1 October 2026), merged to main on 1 October:** a fresh Workhorse or butler cycle opens with
  the last failed run of a script and its output, while nothing has changed since (register
  §4.6dp). Measured in the operator's records: 35 of 122 such cycle openings spent their first
  step re-running the script, which failed the same way every time.
  - **What the desktop will see:** nothing on screen changes. The model's cycle opening may
    carry one more section (at most 1,600 characters, after the cached prefix), and the
    project's audit log gains a `failure-carried` line when it does.
  - **For the shell:** files that change: `prompit_loop.ts`, `prompit_looptypes.ts`,
    `prompit_run.ts`, `prompit_config.ts` (the version). No route, port, permission, process or
    network destination changes; no guard, audit line or alert removed.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and 4 of its files changed (`prompit_config.ts`, `prompit_loop.ts`,
    `prompit_looptypes.ts`, `prompit_run.ts`). Re-merged the same day with one more line in
    `prompit_loop.ts` (a finish-line check also makes a carried failure out of date), re-signed;
    on main the suite ran 835 / 0 (12 ignored) and the courier 41 / 0. **For the desktop version
    bump (Windows and Linux), v12.24 and v12.25 in one pass:** ship main's files as they are now,
    unchanged, with `deno.exe` 2.9.7. Not checked inside either desktop build.
- **v12.26 (1 October 2026), merged to main on 1 October:** the model reads script output without terminal
  colour codes (register §4.6dq). Nothing changes for the shell or on screen: files that change
  are `prompit_loop.ts`, `prompit_looptools.ts`, `prompit_config.ts` (the version). No route,
  port, permission, process, environment variable or network destination changes; the sandbox's
  environment is untouched (no `NO_COLOR`); monitoring reads the raw output as before.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's
    file list is unchanged and 3 of its files changed (`prompit_config.ts`, `prompit_loop.ts`,
    `prompit_looptools.ts`). On main the suite ran 840 / 0 (12 ignored) and the courier 41 / 0.
    **For the desktop version bump (Windows and Linux):** ship main's files unchanged, with
    `deno.exe` 2.9.7. Not checked inside either desktop build.
- **v12.27 (1 October 2026), merged to main on 2 October:** DEPLOY's rows say what to press, by the names on
  screen, and `courier.json` is ready for the paste (register §4.6dr).
  - **What the desktop will see:** every DEPLOY row has a **Next:** line (when not done) and a
    **steps** list, the names to click drawn as keys (`.dep-ui`, tokens only). The Courier row and
    the Discord row say what is wrong with `courier.json` from the courier's own report: a line
    number, never the file's text. The Discord editor no longer offers a block to copy.
  - **The courier changes** (`courier/courier.ts`, `courier/README.md`): it re-reads the Discord
    addresses at every check (no restart after a paste), adds a missing destination's line to
    `courier.json` itself (a verified, minimal edit, never on a file that does not parse, skipped if
    the file changed meanwhile, temp file plus rename, owner-only where modes exist), and names a
    broken file by its line in `courier.status.json` (`startup_error`, `courier_json`). **An installed
    courier keeps its old code until the courier's button in DEPLOY copies the new code in;** on the
    VMs and this PC that is one press each after the desktop update. `courier.json` itself is never
    replaced by that press.
  - **For the shell:** files that change: `prompit_deploy.ts`, `prompit_ui_workspace.js`,
    `prompit.css`, `prompit_config.ts` (the version), `courier/courier.ts`, `courier/README.md`.
    No route, port, permission, process or network destination changes; the courier's permission
    line is unchanged (it already reads and writes its own folder).
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's file
    list is unchanged and 5 of its files changed (`prompit_config.ts`, `prompit_deploy.ts`,
    `prompit_ui_workspace.js`, `prompit.css`, `courier/courier.ts`). On main the suite ran 845 / 0
    (12 ignored) and the courier 45 / 0. **For the desktop version bump (Windows and Linux):** ship
    main's files unchanged, with `deno.exe` 2.9.7. After installing, each machine's courier needs
    DEPLOY's courier button pressed once to take the new courier code. Not checked inside either
    desktop build.
- **v12.28 (2 October 2026), merged to main on 2 October:** the Discord setup opens in its own window,
  and a refused webhook address says which part is wrong (register §4.6ds).
  - **What the desktop will see:** the Discord row's **edit** opens a **DISCORD** window
    (`#conn-modal` in `index.html`, the page's own `.modal`/`.sheet`, tokens only) instead of
    unfolding in the rail; ✕ or Esc closes it; a refresh of the panel behind it keeps what was typed.
    A refused address reads "not a Discord webhook address: <the part that is wrong>" on its line and
    on the Discord row.
  - **The courier changes** (`courier/discord.ts`, `courier/README.md`): `webhookProblem` names the
    failing part in fixed words (never any piece of the address) in `courier.status.json` (`why`),
    in a refused send's receipt and in a refused test. What is accepted is unchanged.
  - **CORRECTION to v12.27's entry:** "DEPLOY's courier button pressed once to take the new courier
    code" was wrong. The Courier row's **set up** shows only while `courier.ts` is absent from the
    courier's folder, so an installed courier has NO button that updates its code. Measured on the
    Windows VM on 2 October: its `courier.ts` (written 1 October, 00:12) is not v12.27's (sha256
    3e30cb3f… against main's b38df10e…), so it runs the code from before v12.27 and reads
    `courier.json` only at start. The Linux VM and this PC were not checked.
    The manual now gives the manual way (delete only `courier.ts`, **↻ re-check**, **set up**, restart
    Windows, **start** if shown; the first three run on a scratch copy, `courier.json` kept byte for
    byte); a proper update button is proposed and not built.
  - **For the shell:** files that change: `index.html`, `prompit_ui_workspace.js`, `prompit.css`,
    `prompit_config.ts` (the version), `courier/discord.ts`, `courier/README.md`. No route, port,
    permission, process or network destination changes.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's file
    list is unchanged and 5 of its files changed (`prompit_config.ts`, `index.html`,
    `prompit_ui_workspace.js`, `prompit.css`, `courier/discord.ts`). On main the suite ran 847 / 0
    (12 ignored) and the courier 48 / 0; main's settings file is byte-for-byte what it was before.
    **For the desktop version bump (Windows and Linux):** ship main's files unchanged, with `deno.exe`
    2.9.7. An installed courier does NOT take the new courier code from the bump: until there is an
    update button, the manual's steps (delete `courier.ts`, **↻ re-check**, **set up**, restart) do it.
    Not checked inside either desktop build.
- **v12.29 (2 October 2026), merged to main on 2 October:** the Discord window polished (register §4.6dt).
  - **What the desktop will see:** the DISCORD window has Discord's logo (`/prompit_logo_discord.svg`,
    the same ungated file the DEPLOY row already loads), the steps on the left ticking from the unsaved
    form, the settings on the right, and a footer with Discard and one Save & apply that shows its
    count, Saving… and ✓ Saved. Saving never closes the window and never raises a dialog; ✕ and Esc
    ask first when something is not saved. Every checkbox and radio button in the page is green
    (`accent-color`), not the browser's blue.
  - **The bug sweep's fixes, outside the window:**
    - `courier/courier.ts`: the courier found its own folder through a percent-encoded URL path, so in
      a folder with a space or an accent (a Windows user named "Jane Doe") it could not read its
      settings or write its report and DEPLOY never heard from it; decoded now (`courierHere`).
    - `courier/courier.ts`: a courier not yet allowed to reach discord.com (Discord switched on since it
      started) claimed each approved message, failed to post it and filed it as failed, so it was
      lost; it now leaves the outbox untouched until it is restarted, its report says so, and the
      phone is paged once ("Discord: waiting for a courier restart"), so nothing goes silent.
    - `courier/courier.ts`: a destination named `constructor` read as filled in; a bad `gotify_url` was
      reported as "(withheld)" because its message held "://".
    - `prompit_deploy.ts`: a save request with no Discord section, or one that did not parse, saved
      Discord as off and rewrote the courier's files; it is refused now.
    Each was measured before and after (the courier's on a live courier run).
  - **The sweep's second round** (the operator: "Fix the sweep results first"):
    - DEPLOY's Courier row offers **update code** when the courier's code on disk differs from
      PROMPIT's `courier/` (the same copy as set up, which keeps `courier.json` and the state), and
      says "running older code" when the files are current but the running courier is not. The
      courier reports `code_sha` and DEPLOY computes the same digest (`courierCodeSha`, both sides).
    - The Discord row says when the courier is not running, and shows the courier's own words about
      `connectors.json` instead of "no webhook address pasted".
    - In the courier: a 15 s timeout on Gotify posts; receipts never written over each other; claims
      stamped when made; Retry-After read from the header; a placeholder line it cannot add is said.
    - `courier/courier.bat` runs the courier from `:run`, its line ending in `& goto :eof`
      (measured: cmd re-read the rewritten file mid-line and lost the exit code; now it does not, and
      `:run` was found at all 512 byte offsets of the LF file). `courier.sh` unchanged.
    - Mine is a checkbox, at most one ticked, which can be cleared.
  - **For the shell:** files that change: `index.html`, `prompit_ui_workspace.js`, `prompit.css`,
    `prompit_config.ts` (the version), `prompit_deploy.ts`, `courier/courier.ts`,
    `courier/discord.ts`, `courier/outbox.ts`, `courier/courier.bat`. No route, port, permission,
    process or network destination changes; the courier's permission line is unchanged.
  - **The merge:** main verifies OK, 100 files, key d7b6-88d9, pin unchanged; the signed set's file
    list is unchanged and 9 of its files changed (`prompit_config.ts`, `prompit_deploy.ts`,
    `index.html`, `prompit_ui_workspace.js`, `prompit.css`, `courier/courier.ts`, `courier/discord.ts`,
    `courier/outbox.ts`, `courier/courier.bat`). On main the suite ran 861 / 0 (12 ignored) and the
    courier 56 / 0; main's settings file is byte-for-byte what it was before. **For the desktop
    version bump (Windows and Linux):** ship main's files unchanged, with `deno.exe` 2.9.7. After
    installing, each machine's Courier row offers **update code** (its courier runs older code);
    press it, then restart the machine. Not checked inside either desktop build.
- **v12.30 (2 October 2026), merged to main on 3 October:** Discord bot channels (post and read), the support
  queue on the butler desk, and the prompt and answer caches (register §4.6du).
  - **What the desktop will see:**
    - In the DISCORD window, each destination has a second line: **Webhook** or **Bot**. A bot channel
      has a channel ID, and **Not read** / **My butler reads it** / **Support queue**, with its
      project, **Who may write** or four limits.
    - The Developer Portal steps, the bot token's line, and the read status per channel.
    - A ninth butler-desk view, **SUPPORT** (`#butler-support`, `#btl-n-support` in `index.html`).
  - **New in the server:**
    - The module `prompit_support.ts`. It is SIGNED (`INTEGRITY_SERVER_MODULES` and the packager's
      `BUILD_ONLY`), so the signed set grows from 100 to 101 files.
    - Routes behind the token: `GET /api/support` (read-only, listed in the suite's GET-purity allowlist),
      and `POST /api/support/answer`, `/faq`, `/drop` and `/starter`.
    - The butler task source `support`.
    - Per support project, a queue file `.prompit_loop/<key>/support.json`.
  - **The model's write wall gains `inbox/discord/`.** Models may read it and never write there, by any
    spelling. PROMPIT's own editor cannot save there either.
  - **The courier changes** (`courier/discord.ts`, `courier/courier.ts`, `courier/README.md`):
    - **Reaching Discord:** the bot posts and reads through `https://discord.com/api/v10` (the same
      host `discord.com:443` as before, no new network destination). It sends the User-Agent
      `DiscordBot (prompit-courier, 12.30)`.
    - **The token:** `courier.json` gains `discord_bot_token`. The courier adds its placeholder line
      itself, PROMPIT never reads it, and nothing it writes repeats it.
    - **Its own folder** gains `support-in/` (it writes, PROMPIT takes in and deletes) and
      `support-out/approved|sent|failed` (PROMPIT writes, it posts and files receipts, PROMPIT reads
      them back and deletes them). PROMPIT's server now reads, writes and deletes there; it still
      never reads `courier.json`.
    - **The generated permission line** gains, for each butler-mode read, exactly
      `<project>\inbox\discord` (read and write). PROMPIT makes that folder through `safeTarget` on
      Save & apply.
    - **New pages:** "Discord: cannot read …", "Discord: reading … again", "Discord: N new for …", and
      support reply failures. New alert kinds from PROMPIT with phone wording: `support-escalated`,
      `support-cap`, `support-queue-full`, `support-refused`.
    - **`main()` is exported** so a rig can run the real loop. Run as a program it starts exactly as
      before.
  - **Rollback:** `captureSnapshot` takes an opt-in `reuseIfSame`, used only by support turns. When
    the tree is byte for byte the newest point (by content address), that point is reused and no
    manifest is written. Every other caller is unchanged. Every point now leaves `inbox/discord/`
    out, as it leaves out the outbox's decided folders, so a restore never deletes Discord messages.
  - **Settings:** the saved desk view may be `support` (`sanitizeProjectPrefs`).
  - **For the shell:**
    - Files that change: `index.html`, `prompit.css`, `prompit_ui_workspace.js`,
      `prompit_ui_butlerdesk.js`, `prompit_config.ts` (the version), `prompit_state.ts`,
      `prompit_deploy.ts`, `prompit_paths.ts`, `prompit_outbox.ts`, `prompit_butlerstate.ts`,
      `prompit_run.ts`, `prompit_butlerdesk.ts`, `prompit_http.ts`, `prompit_snapshots.ts`,
      `prompit_sign.ts`, `prompit_package.ts`, `courier/courier.ts`, `courier/discord.ts`, and the
      new `prompit_support.ts`. Docs: `PROMPIT_MANUAL.md`, `courier/README.md`, `CLAUDE.md`.
    - No port, process or network destination changes for PROMPIT itself.
  - **Measured:**
    - In WR: the suite and the courier tests (numbers in the register).
    - A live run on this PC: the real server and the real courier, a stand-in Discord and engine.
    - The prompt cache on the Windows VM's real llama.cpp (27B, a 20 GB card): the first turn read 8,092
      tokens in 7.6 s, the next reused 7,983 and read the rest in 0.4 s.
  - **Not verified:** the real Discord (needs the operator's bot), Linux (due by the verification rule,
    since `writeRefusedReason` changed; the Linux VM was off), and either desktop build.
  - **The merge:** main verifies OK, **101 files** (the signed set grew by one, `prompit_support.ts`),
    key d7b6-88d9, pin unchanged. 18 signed files changed: `prompit_config.ts`, `prompit_state.ts`,
    `prompit_deploy.ts`, `prompit_paths.ts`, `prompit_outbox.ts`, `prompit_butlerstate.ts`,
    `prompit_run.ts`, `prompit_butlerdesk.ts`, `prompit_http.ts`, `prompit_snapshots.ts`,
    `prompit_sign.ts`, `prompit_package.ts`, `index.html`, `prompit_ui_workspace.js`,
    `prompit_ui_butlerdesk.js`, `prompit.css`, `courier/courier.ts`, `courier/discord.ts`.
    On main the suite ran 889 / 0 (12 ignored) and the courier 90 / 0; lint, check and the page check
    clean; main's settings file is byte for byte what it was before.
  - **For the desktop version bump (Windows and Linux):** ship main's files unchanged, with `deno.exe`
    2.9.7. The bundle gains the module `prompit_support.ts` (the packager's `BUILD_ONLY` lists it).
    After installing, each machine's Courier row offers **update code** (the courier's code changed):
    press it, then restart. Not checked inside either desktop build.
  - **Finding at the Windows VM's 0.2.9 install (3 October), for the installer:** the courier runs on
    the APP's own `%LOCALAPPDATA%\PROMPIT\deno.exe` (DEPLOY writes `Deno.execPath()` into its
    launcher), and Windows locks a running exe. `installer-hooks.nsh` does nothing about a running
    deno, so `setup.exe /S` over a live courier risks a write error on `deno.exe`. That outcome was
    not measured: it was avoided.
    - For the VM install, the courier's task (`PROMPIT courier <id>`) was disabled and stopped, and
      its conhost, cmd and deno were ended. The installer then ran (exit 0), and the task was
      enabled and started again. Afterwards: manifest `a70f6eb1` (main's), verify OK, 101 files,
      the courier running on the new `deno.exe`.
    - Worth building into the installer's hooks: stop that task (and, on uninstall, the Gotify one)
      before the files are written, then start it again.
- **v12.31 (3 October 2026), merged to main on 3 October together with v12.32:** the Discord bot steps fixed after the operator's first
  real setup (register §4.6dv).
  - **What the desktop will see:** in the DISCORD window, the bot steps in the order they are done
    (Create the bot, Paste the bot token, Invite the bot, Message Content Intent), each ticked only on
    its proof; a new first bot step, **Courier updated**; any step's instructions open from its **?**
    or its name; Discord's own button names (User Settings, App Settings, Advanced, Reset Token,
    Installation Contexts and the rest).
  - **An older courier is named:** when a bot channel is saved and the courier's report has no
    `bot_token` field (a courier from before v12.30), the chip, the Discord row and the step say the
    courier is older than v12.30, instead of "no webhook address pasted".
  - **The courier changes** (`courier/discord.ts` only): a test result carries `via` ("bot" or
    "webhook") once the destination is known; each bot read's report carries `text_seen` (a message
    WITH text was read once); the User-Agent says `12.31`. No new file, folder, host or permission.
  - **For the shell:** files that change: `prompit_ui_workspace.js`, `prompit.css` (the step's name
    shows a pointer and a focus ring), `prompit_config.ts` (the version), `courier/discord.ts`. Docs: `PROMPIT_MANUAL.md`, `CLAUDE.md`. No server module, route,
    port or process changes. The signed set stays at 101 files.
  - **For the desktop version bump:** after installing, each machine's Courier row offers **update
    code** again (the courier's code changed): press it, then restart. Until then, once a v12.30
    courier reports a read without `text_seen`, the window lights **Courier updated** (it needs
    v12.31 from that point); a courier from before v12.30 is named on the chip and the row too.
  - **Measured:** in WR, the suite 895 / 0 (12 ignored) and the courier 92 / 0; the window in a real
    browser on a scratch copy, through every courier state from the operator's case to text seen.
  - **Not verified:** the real Discord (the operator's bot), Linux, either desktop build.
- **v12.32 (3 October 2026), merged to main on 3 October together with v12.31:** the top bar, the preview drawer's head
  and the chat counters, as the operator chose them from UI draft 1 (register §4.6dw).
  - **What the desktop will see:**
    - The header has no MODE or VIEW words.
    - One **?** stands before two icons, Desktop and Promport.
    - The engine chip opens with the engine's state and its dot.
    - **STOP ALL** is unchanged.
    - The connection is a dot that says **OFFLINE** in red when it drops.
    - **▶ Preview** replaces "Preview / Run".
    - In the preview drawer, widen/narrow and close are icon buttons.
    - The chat counters are one pill.
    - Promport's file view has **↻ refresh**.
  - **For the shell:**
    - Files that change: `index.html`, `prompit.css`, `prompit_ui_rail.js`,
      `prompit_ui_engine.js`, `prompit_ui_init.js`, `prompit_ui_wire.js`,
      `prompit_ui_workspace.js`, `prompit_config.ts` (the version). Docs: `PROMPIT_MANUAL.md`,
      `CLAUDE.md`.
    - No server module, route, port, process or courier change. The signed set stays at 101 files.
    - Ids the shell might look for are all kept: `#llama-live` moved INTO `#engine-chip`, and
      `#net-dot2` / `#net-text` are inside the new `#net-pill`. `#drawer-wide` is now an
      icon button whose drawing follows `#drawer.wide`.
  - **For the desktop version bump:** ship the merged files unchanged. Nothing to do on each machine:
    the courier is not touched by v12.32 (v12.31's **update code** still applies).
  - **Measured:**
    - In WR, the suite 902 / 0 (12 ignored) and the courier 92 / 0.
    - The real page on a scratch copy at 1600 px. The header leaves 407 px spare with no engine.
      Each chip state was checked: running, crash loop, CLI, another engine.
    - The connection was checked online and offline.
    - Widen/narrow was checked by click and by reload.
    - Promport's ↻ refresh showed a file added on disk only after it was pressed.
  - **Not verified:** either desktop build, Linux, macOS.
  - **The merge (v12.31 + v12.32, one act):**
    - Main verifies OK, **101 files**, key d7b6-88d9, pin unchanged.
    - 9 signed files changed: `prompit_config.ts`, `index.html`, `prompit.css`,
      `prompit_ui_workspace.js`, `prompit_ui_engine.js`, `prompit_ui_init.js`, `prompit_ui_rail.js`,
      `prompit_ui_wire.js`, `courier/discord.ts`.
    - On main the suite ran 902 / 0 (12 ignored) and the courier 92 / 0; lint, check and the page check
      were clean.
    - Main's settings file is byte for byte what it was before. Backup:
      `<backup-folder>`.
  - **For the desktop version bump (Windows and Linux):**
    - Ship main's files unchanged, with `deno.exe` 2.9.7. The bundle's module list does not change.
    - After installing, each machine's Courier row offers **update code**, because `courier/discord.ts`
      changed in v12.31. Press it, then restart.
    - Not checked inside either desktop build.
- **v12.33 (3 October 2026), merged to main on 3 October:** a bug sweep and security audit of v12.30 to v12.32,
  the fixes applied (register §4.6dx).
  - **The courier changes again** (`courier/discord.ts`). After installing, each machine's Courier row
    offers **update code**: press it, then restart.
    - New in its report: `today.not_allowed` per read channel, and `channel` on a bot test.
    - New in its state: `bot_id` per read channel, and `auto_done` in the day.
    - The User-Agent says `12.33`.
    - No new host, folder or permission.
  - **The server:**
    - `prompit_support.ts`, `prompit_run.ts`, `prompit_butlerdesk.ts`.
    - `prompit_deploy.ts`: the connectors answer gains `courier.running_current` / `code_current`,
      and DEPLOY refuses a folder overlapping a project.
    - `prompit_state.ts`.
    - `prompit_paths.ts`: `support-in/` and `support-out/` are refused to models, and `courier.json`
      is sensitive.
    - `prompit_preview.ts`: a project root may not overlap the courier, Gotify or key folder.
    - No new route or module; the signed set stays at 101 files.
  - **The page:**
    - `index.html`: the connection pill starts grey.
    - `prompit.css`, `prompit_ui_workspace.js`, `prompit_ui_engine.js`, `prompit_ui_city.js`,
      `prompit_ui_butlerdesk.js`.
  - **For the shell:** a project registered inside the app's own courier, Gotify or key folder is now
    refused with a reason.
  - **Measured:** in WR, the suite 915 / 0 (12 ignored) and the courier 99 / 0.
  - **Not verified:** the real Discord, either desktop build, Linux.
  - **The merge:**
    - Main verifies OK, **101 files**, key d7b6-88d9, pin unchanged.
    - 15 signed files changed: `prompit_config.ts`, `prompit_support.ts`, `prompit_run.ts`,
      `prompit_butlerdesk.ts`, `prompit_deploy.ts`, `prompit_state.ts`, `prompit_paths.ts`,
      `prompit_preview.ts`, `index.html`, `prompit.css`, `prompit_ui_workspace.js`,
      `prompit_ui_engine.js`, `prompit_ui_city.js`, `prompit_ui_butlerdesk.js`, `courier/discord.ts`.
    - On main the suite ran 915 / 0 (12 ignored) and the courier 99 / 0; lint, check and the page check
      were clean.
    - Main's settings file is byte for byte what it was before. Backup:
      `<backup-folder>`.
  - **For the desktop version bump (Windows and Linux):**
    - Ship main's files unchanged, with `deno.exe` 2.9.7. The bundle's module list does not change.
    - After installing, each machine's Courier row offers **update code**, because `courier/discord.ts`
      changed. Press it, then restart. Until then the Discord window lights **Courier updated** for a
      bot channel, which is correct.
    - Not checked inside either desktop build.
- **v12.34 (3 October 2026), merged to main on 3 October:** the operator's final plan for one version (register §4.6dy).
  - **The courier is restarted by PROMPIT, never by restarting the computer.** After **update code**, and after a
    Save & apply that changes the courier's permission line, PROMPIT restarts the courier itself, then waits for the
    courier's own report (up to 60 s) and says how it went. **restart** on the Courier row, and **restart courier** in
    the Discord window, do it again when that did not finish. Route: `POST /api/deploy/courier-restart`.
    - **Windows:** only THIS install's courier. PowerShell lists every `deno.exe`, `cmd.exe` and `conhost.exe` with its
      command line; PROMPIT keeps those whose command line names this install's courier folder (edge-checked, so
      another install's courier is never in the list), stops its scheduled task, then stops the processes by id,
      cmd first, each only while its command line still hashes to the one listed, and starts it again through its
      task (`schtasks /Run`), or through its launcher as **start** does when it has no task. The launcher path
      opens the courier's console window, as **start** always has; through a task it stays hidden.
    - A Task Scheduler list that cannot be read refuses the restart, with the reason, rather than risk a second courier.
    - **For the shell:** this needs nothing new. The server already runs with the launcher's `--allow-run`, and it
      runs `powershell` and `schtasks` as DEPLOY always has. The desktop app's own courier
      (`%LOCALAPPDATA%\PROMPIT-courier`, task `PROMPIT courier <8 hex>`) is restarted the same way.
    - **The first update to v12.34's courier code works too:** the restart is PROMPIT's, so the courier running the
      old code is stopped and the new one started; nothing has to be done by hand.
    - **Linux:** `systemctl --user restart` of this install's unit, or the transient unit **start** made, stopped and
      started again. **Not verified on Linux.**
    - **Measured on Windows (this PC):** the stop script against a fake courier this test started (cmd and deno
      stopped, cmd first; a bystander deno in another folder, listed with a wrong command line, left running). The
      measurement found a real bug first: a PowerShell function named `H` never ran (`h` is Get-History's alias), so the
      identity check was skipped; fixed and measured again. Then the whole restart on a scratch PROMPIT with the real
      courier code: stopped and started again through its launcher, reported back in about 1 s, 3.7 s in all; main's
      courier and the desktop dev build's courier, running on the same PC, were not touched.
    - **Not verified:** the scheduled-task path (`Stop-ScheduledTask` / `schtasks /Run`) on a real task; inside either
      desktop build.
  - **The splash plays PROMPIT's opening [in place: desktop 0.2.13; WITHDRAWN by v12.54, see that entry in §8].**
    The operator, 12 October 2026: "Is it possible to remove the PROMPIT startup animation instead so the app opens
    faster?", and for the browser page "too". Since v12.54 PROMPIT's files hold no opening at all (no `#splash`, no
    `@keyframes sp-…`), so what follows describes desktop 0.2.13 to the build before v12.54 and nothing later; the
    `#opened` address in step 3 is still accepted.
    The operator, 3 October 2026: "I don't
    like the Starting PROMPIT message when launching the app. Can't the PROMPIT animation already serve as the
    stand-in for that?" Both sides are in place. The shell's was built in desktop 0.2.13 (its `PROMPIT_REQUESTS.md`
    item 15), as follows:
    1. **The splash page** (`ui/splash.html`, still no script, nothing remote) plays the opening: the wordmark built
       from main's own files at build time, so it can never differ from the app's. Take the `<svg id="brandmark"
       class="bm" …>…</svg>` element from `index.html` (without its `id`), inside `<div id="splash" class="on">`,
       and from `prompit.css` the mark's rules (`svg.bm`, every `.bm …` rule, `@keyframes bm-blink` and its
       reduced-motion rule) and the opening's (every `#splash …` rule and every `@keyframes sp-…`). The rules use two
       of PROMPIT's tokens, `--brand` (`#f2f2fa`) and `--accent` (`#1fe86a`): define them on the splash's `:root` with
       main's values. Nothing else changes: true black, the mark centred.
    2. **The handoff:** load the app only when the server is ready AND at least 4.2 s after the splash appeared (the
       opening ends at about 3.95 s), so it is never cut off. A server slower than that leaves the finished mark
       showing (its blink carries on) until it is ready.
    3. **The address:** `http://127.0.0.1:<P>/?t=<token>#opened`. PROMPIT reads `#opened` once, before it takes the
       token off the address bar, skips its own opening, and removes the mark, so a reload plays the opening as always.
       **`nav.rs` must accept the `#opened` fragment on the app's URL**: a judge that compares the whole URL would
       refuse the navigation. Nothing else reads the fragment, and it never reaches the server. (`nav.rs` already
       judged only scheme, host, port and credentials, so it needed no change; a desktop test now pins that.)
    4. With reduced motion asked for, the opening does not play (as in the page): the finished mark only.
       - **The shell's one rule of its own:** the splash has no script, so it cannot skip the opening the way the page
         does. With reduced motion, `#splash.on *` gets no animation, which leaves the finished mark. This rule is the
         shell's, not taken from `prompit.css`.
    - **The shell's build STOPS** if the mark or any of those rule groups is missing from the shipped files, or if the
      rules come to use a token other than `--brand` and `--accent`. A PROMPIT change to the mark or the opening
      therefore shows up at the desktop's next build, not as a silently different splash.
    - **Measured by the desktop session:**
      - Windows (WebView2): the opening ran; with reduced motion emulated, nothing animated; the app loaded 4.26 s after
        the splash; PROMPIT then showed no `#splash.on`, and `?t=` and `#opened` were gone.
      - Linux (WebKitGTK, Xvfb): the opening built in screenshots at 2 s and about 4 s; the page connected at 5.5 s;
        PROMPIT then showed no `#splash.on`, and the address was clean.
      - Not tried: reduced motion under WebKitGTK.
  - **The courier changes again** (`courier/discord.ts`, `courier/courier.ts`); **update code** now restarts it (above).
    - **A support channel answered in private:** the courier opens a direct message with the person who asked
      (`POST /users/@me/channels`), says there the question was received, takes the question and takes it down from
      the channel (`DELETE /channels/{id}/messages/{id}`, which needs the bot's **Manage Messages** there), reads
      what the person adds in that conversation (`GET` on the DM channel) and posts the answers there. All on
      `discord.com:443`, which a bot channel already grants: **no new host, folder or permission line.**
    - New in its report, per read channel: `private`, `conversations`, `closed_today`, `delete_problem`.
    - New in its state, per read channel: `dms`, `asked`, `to_delete`, `noted`, `closed_today` (bounded: 50
      conversations, 1,000 questions for 14 days, 200 waiting take-downs).
    - The User-Agent says `12.34`.
  - **The server:** `prompit_config.ts`, `prompit_deploy.ts` (the restart, its process list and stop script, the
    two new guide links in `DEPLOY_URLS`), `prompit_http.ts` (the route), `prompit_support.ts` (a butler-read
    channel's queue), `prompit_butlerstate.ts`, `prompit_butlerdesk.ts`, `prompit_run.ts`, `prompit_watchmatch.ts`,
    `prompit_state.ts` (`engine_loads`, the private setting), `prompit_engine.ts` (each load timed).
    - New records: `.prompit_loop/<project>/discord-read.json` (where a butler stands with a channel's messages),
      and `engine_loads` in `prompit_state.json` (the last eight loads).
    - No new module; the signed set stays at 101 files.
  - **The page:** `index.html` (the DEPLOY guide window, re-check in the Discord window, RECENT LOADS in the ENGINE
    popover, the profile row), `prompit.css`, `prompit_ui_workspace.js`, `prompit_ui_engine.js`,
    `prompit_ui_profiles.js`, `prompit_ui_butlerdesk.js`, `prompit_ui_core.js` (`#opened`), `prompit_ui_init.js`.
  - **Measured:** in WR, the suite 936 / 0 (12 ignored) and the courier 106 / 0; check, lint (69 files) and the page
    check clean; 90 new breaks seen to fail, and the full sweep of all 70 break scripts (1,284 breaks) clean; the identity
    proofs pass.
  - **Not verified:** real Discord (DMs, take-downs, the closed-DM note: a stand-in only), a real llama-server load
    timed (measuring needs the operator's OK), Linux, either desktop build.
  - **The merge:**
    - Main verifies OK, **101 files**, key d7b6-88d9, pin unchanged.
    - 20 signed files changed: `prompit_config.ts`, `prompit_state.ts`, `prompit_engine.ts`,
      `prompit_butlerstate.ts`, `prompit_deploy.ts`, `prompit_watchmatch.ts`, `prompit_run.ts`,
      `prompit_butlerdesk.ts`, `prompit_http.ts`, `prompit_support.ts`, `index.html`, `prompit.css`,
      `prompit_ui_core.js`, `prompit_ui_workspace.js`, `prompit_ui_engine.js`, `prompit_ui_init.js`,
      `prompit_ui_butlerdesk.js`, `prompit_ui_profiles.js`, `courier/courier.ts`, `courier/discord.ts`.
    - On main the suite ran 936 / 0 (12 ignored) and the courier 106 / 0; lint, check and the page check
      were clean.
    - Main's settings file is byte for byte what it was before. Backup:
      `<backup-folder>`.
  - **For the desktop version bump (Windows and Linux):**
    - Ship main's files unchanged, with `deno.exe` 2.9.7. The bundle's module list does not change.
    - After installing, each machine's Courier row offers **update code**: press it, and PROMPIT restarts the courier
      itself. No restart of the computer.
    - The splash (above) is the shell's own change: built in desktop 0.2.13.
    - **Installed on the Windows VM as desktop 0.2.13** (3 October): the installer's exit code 0; the installed manifest
      equals main's (`7ec8ef18`); verify OK, 101 files; the courier task running again on the app's new `deno.exe`, its
      report fresh. Its courier folder still runs older courier code until **update code** is pressed there, which is
      the first real run of the restart through a scheduled task (`PROMPIT courier e7260603`).
- **v12.35 (3 October 2026), merged to main on 3 October:** a fix for one button (register §4.6dz).
  - **APPROVE and REJECT in OUTBOX answered "unknown project".** The page sent the decision as an object where text
    is needed, so the server read no project. One page call, `prompit_ui_workspace.js`; the same line is in every
    page back to v12.29 (the oldest checked), so a v12.34 install has it too. Nothing else changed: no courier, no
    server route, no new file, no new permission, no setting.
  - **The version line:** `prompit_config.ts` (`PROMPIT_VERSION`) and `CLAUDE.md` say v12.35. The signed set stays at
    101 files; the changed signed files are `prompit_config.ts` and `prompit_ui_workspace.js`.
  - **For the desktop version bump:** ship main's files unchanged. **No update code is needed**: the courier did not
    change. A machine on v12.34 only needs the new build to get the working buttons.
  - **Measured:** in WR, the suite 938 / 0 (12 ignored) and the courier 106 / 0; check, lint (69 files) and the page
    check clean; the identity proofs pass. In the real page on a scratch copy: before the fix, APPROVE gave the
    "unknown project" dialog and filed nothing; after it, the request was filed as approved and a rejection as
    rejected.
  - **Not verified:** a real send through the courier to Discord, either desktop build, the Windows VM, Linux.
  - **The merge:**
    - Main verifies OK, **101 files**, key d7b6-88d9, pin unchanged.
    - 2 signed files changed: `prompit_config.ts`, `prompit_ui_workspace.js`.
    - On main the suite ran 938 / 0 (12 ignored) and the courier 106 / 0; lint, check and the page check were clean.
    - Main's settings file is byte for byte what it was before. Backup:
      `<backup-folder>`.
  - **Installed on the Windows VM as desktop 0.2.14** (3 October): the installer's exit code 0; the installed manifest
    equals main's (`eadd5615`); verify OK, 101 files; the courier task running again on the app's new `deno.exe`, its
    report fresh; the installed page carries the fix (the `post` call is there, the old `api` call is gone). Not
    pressed on the VM: the operator's own test bed.
  - **Said to the operator, not changed:** a destination marked as theirs lets a project send a NOTE without
    approval; a MESSAGE addressed to that destination by name still waits for it. That is the code as built (v12.6).

- **v12.36 (4 October 2026), merged to main on 4 October:** the operator's "sounds good. Go" to an approval toggle, and six more items for
  the same version (register §4.6ea).
  - **Approval can be switched off for the operator's own Discord channel.** In the Discord window (DEPLOY, Connectors) the
    destination marked **Mine** has a checkbox, **Messages to this channel wait for my approval**, ticked by default. Unticked
    and saved, a MESSAGE a butler writes to that destination goes out the way a NOTE always has: no tap, the same daily
    cap (shared with notes), no link (a link still waits), at most 1,900 characters, mentions and link previews off. Every
    other destination, and email, keep asking. Switching it off is written to the audit (`outbox-approval`) and sent to the
    phone (alert kind `approval-off`, severity warn); switching it back on is audited and does not page. The model is told
    which mode is on (its system prompt, the note after it writes a request, a Discord-started task's text), so it does not
    wait for an approval that will not come.
  - **For the shell (the courier changed, so update code is needed):**
    - `courier/discord.ts` is the only courier file that changed. After **update code** PROMPIT restarts the courier itself
      (v12.34). Nothing new for the shell to ship: no new host, folder, permission, setting file or process. The courier's
      permission line is unchanged.
    - `connectors.json` gains one optional key, `auto_send: true`, on the destination marked Mine, in a webhook or a bot
      destination. The courier's report (`status.discord.destinations[]`) carries `auto_send: true` for that destination
      only when its own copy of the settings has it, so PROMPIT's window can say what THIS courier does, not what it was
      asked. Absent means every message waits, as before.
    - **An older courier is safe:** main's v12.35 courier parser was run on a file carrying the key, webhook and bot: it
      parses the file, ignores the key, and keeps asking for approval. Until **update code** the window says "the courier has
      not confirmed it yet" and names the button.
  - **Approving in OUTBOX woke the butler again (the operator's item 1).** A watcher with no pattern watches the whole project,
    and an approval moves files (`outbox/x.json` to `outbox/approved/`, then the courier's receipt to `outbox/sent/`): the
    watcher took each for a change. Fix: `outbox/` at the project's ROOT is never a watched change (rooted: a project's own
    `src/outbox/` is still watched). Measured on this PC with a whole-project watcher and one approval: v12.35 queued a task
    ("queued for 5 change(s)"), v12.36 none. Nothing for the shell.
  - **A Discord task used no engine profile, and the butler gave up on a big model while it loaded (item 2).**
    - A task PROMPIT queues for new Discord messages took the butler's own default profile only; the operator's butler had
      none (the profile sat on its watcher), so the engine was never started and the task ran against nothing (five tries of
      "inference engine went away"). Now: the butler's default, else its watcher's profile (said in the audit), else none; and
      with no engine and nothing to start one with the task is refused AT ONCE with the reason (what to do), paged once
      per streak, not once per try.
    - The butler waited about a minute (4 + 8 + 16 + 32 s) for an engine it had started; the ENGINE panel waits ten
      minutes. On the Linux VM the Qwen 27B (IQ4_XS, 32k, load auto) takes 84 s: it was refused at 61 s while still loading
      (reproduced on the old code). Now the butler waits as the panel does (while the process lives, up to ten minutes).
    - **Windows and Linux do not differ here.** The same code runs on both; the 27B loads on Linux through PROMPIT
      (measured: 44 to 93 s depending on context and load mode; 78 s through a butler profile, the task then finished
      correctly). Why the operator did not see it on Windows was not established: the register (§4.6do) records the 27B
      at 32k taking 58 to 123 s on the Windows VM, so the old one-minute wait could have bitten there too whenever the
      butler started the engine itself; with the engine already running (started from the ENGINE panel) the butler never
      waits at all. Not re-measured on Windows (the VM was off).
  - **Butler mode's ↻ refresh re-reads the files and folders (item 4).** It re-read only the roster; a butler's own file
    events are not drawn on purpose (a headless run belongs to no tab), so new files showed only after a switch of mode.
    Page file only (`prompit_ui_rail.js`), every platform; not a WebKit or caching problem (measured in WebKitGTK 2.52).
  - **The Linux sandbox is bubblewrap AND Deno's permissions (item 3).** Deno's `--allow-*` / `--deny-*` flags confine every
    sandboxed run on every OS; the OS wall comes on top (Windows: a Job Object and a Low-integrity token; Linux:
    bubblewrap with `/` read-only, the project writable, no network, private pid, ipc and uts; macOS: seatbelt, which has
    never been run). A FAQ that says "bubblewrap and not Deno" is half the answer: both are there, and the flags come
    first. Reads are not OS-confined on any OS; the terminal is outside both.
  - **The opening is static on the Windows desktop, fine on Linux (item 5): a finding for the shell, nothing changed.** Both
    places that play the opening ask the system first. PROMPIT's own (`prompit_ui_init.js`, `runSplash`) plays nothing under
    `prefers-reduced-motion: reduce`, and the shell's splash is static for the same query by its own CSS rule. WebKitGTK
    reports no preference (Linux: it plays); this PC's browser pane reports none; the Windows VM's WebView2 was NOT checked
    (the VM was off). If Windows has **Animation effects** off (Settings, Accessibility, Visual effects: the IoT VM and
    remote sessions often do), WebView2 reports `reduce` and both skip the animation. To check in the app:
    `matchMedia("(prefers-reduced-motion: reduce)").matches`. Honouring the system's request is the right default; playing
    the four-second opening regardless would be the operator's decision, for the shell and the page together.
  - **The Deno notice (item 6): a proposal for the shell, nothing changed here.** Every package built with
    `PROMPIT_DESKTOP_UNRELEASABLE=1` prints "NOT DISTRIBUTABLE: THIRD_PARTY_NOTICES.md's Deno section is incomplete" and
    `desktop_build.json` says `"mode": "release"`, `"distributable": false`. The gate is right: the section's seven open items
    (the Rust crates list for Deno 2.9.7, the link map, three LLVM licence texts, PartitionAlloc's, the NOTICE files, the
    dual-licence choices, and a review) are real and some are the operator's to sign. What can change is the LABEL: a build
    made with the override is a TEST build and could say so (`"mode": "test"`, one calm line, no "blocking" wording), while a
    build made without it refuses exactly as now. Rewording the notice so the gate opens would lower a guard; not done.
  - **The version line:** `prompit_config.ts` (`PROMPIT_VERSION`) and `CLAUDE.md` say v12.36; the courier's User-Agent says
    12.36. The signed set stays at 101 files; the changed signed files are `prompit_config.ts`, `prompit_state.ts`,
    `prompit_deploy.ts`, `prompit_outbox.ts`, `prompit_protocol.ts`, `prompit_run.ts`, `prompit_support.ts`,
    `prompit_watchmatch.ts`, `prompit_ui_rail.js`, `prompit_ui_workspace.js`, `prompit.css` and `courier/discord.ts`.
  - **For the desktop version bump:** ship main's files unchanged. **Update code is needed** on every machine
    that runs a courier (the courier changed); PROMPIT restarts it itself afterwards.
  - **Measured:** in WR on Windows the suite 949 / 0 (12 ignored) and the courier 111 / 0; on the Linux VM the suite
    948 / 0 (13 ignored: one more Windows-only test) and the courier 111 / 0; check, lint (69 files) and the page check clean;
    the identity proofs pass; 67 new breaks all seen to fail, 852 older breaks on the changed files re-run and all seen to
    fail (seven re-aimed before the sweep, an eighth found by it and re-aimed after). **The real-Chrome render tests flaked**
    (four of six full WR runs each lost one to a timeout of about 20 s; an untouched copy of main does the same: 1 of 3 full
    runs, and 2 of 8 repeats of the five tests, WR 1 of 8; no render code changed; each passes alone). In the real page on a scratch copy: the checkbox shows on the
    Mine destination only, unticking and Save & apply put `auto_send` on that destination alone, the audit and the phone
    alert were written, and OUTBOX labelled that row "goes out by itself" and no other; Butler mode's ↻ showed a file
    created behind the page's back.
  - **Not verified:** a real send through the courier to Discord (no bot or webhook was used; the courier's sending is
    tested with a stand-in); either desktop build; the Windows VM; the opening on any Windows machine; the watcher fix on
    Linux (its live before and after ran on this PC; on Linux only the unit tests ran).
  - **The merge:**
    - Main verified OK, **101 files**, key d7b6-88d9, pin unchanged, no key beside it.
    - 12 signed files changed: `prompit_config.ts`, `prompit_state.ts`, `prompit_deploy.ts`, `prompit_outbox.ts`,
      `prompit_protocol.ts`, `prompit_run.ts`, `prompit_support.ts`, `prompit_watchmatch.ts`, `prompit_ui_rail.js`,
      `prompit_ui_workspace.js`, `prompit.css` and `courier/discord.ts`. Copied with them, outside the signed set:
      `CLAUDE.md`, `PROMPIT_MANUAL.md`, `prompit_test.ts` and `courier/discord_test.ts`; this contract and the register after
      the gates.
    - On main the suite ran 949 / 0 (12 ignored) and the courier 111 / 0; check, lint (69 files) and the page check (3 PASS,
      64 notes) were clean; every page file passes `node --check`.
    - Main's settings file is byte for byte what it was before. The suite had left three `zz_*-partner` keys, turned `deploy`
      from null into `{}` and added an empty `engine_loads`; they were put back. Backup:
      `<backup-folder>`.
    - **Nothing else was touched:** neither courier, the desktop folder, either VM. **The courier code changed, so each
      machine's courier needs update code** once its PROMPIT is on this version.
  - **Installed on the Windows VM as desktop 0.2.15** (4 October, on "linux updated. Windows VM now up"; the Linux desktop was
    updated by the operator and not checked from here): the installer's exit code 0; the installed manifest equals main's
    (`29c6b414`); verify OK, 101 files, key d7b6-88d9; deno 2.9.7; the courier task running again on the app's `deno.exe`, its
    report 15 s old; the installed files carry v12.36 (the approval row, `butlerRefresh`, `auto_send` in the shipped courier
    code, the watcher's airlock rule, `butlerEngineReady`). Its courier folder still runs the older courier code until
    **update code** is pressed there. Not pressed on the VM: the operator's own test bed.
- **v12.37 (5 October 2026), merged to main on 5 October:** the operator's six items after v12.36, from their own use with five
  screenshots ("Go" on 5 October after a plan). No change to anything the shell does: the launch line, the token handoff, the
  window and stopping are as in §3 to §5. Register §4.6eb.
  - **The modes were renamed (item 6): for the shell, the website and any text that names them.**

    | Was | Is | Id in the page, the settings and the API (unchanged) |
    |---|---|---|
    | Chat | **Pep** | `oneshot` |
    | Workhorse | **Pump** | `loop` |
    | Butler | **Prop** | `butler` |
    | CLI | CLI | `cli` |

    The ids are what every stored preference holds, so nothing migrates. "Chat" as the conversation (the CHAT column, New
    Chat, saved chats) and "butler" as the character keep their words. A desktop installer text, a store page or the website
    that says Chat, Workhorse or Butler mode should now say Pep, Pump or Prop. The two new icons (a hand pump, a three-blade
    propeller) are drawn inside the page; the shell ships no copy of them.
  - **Each mode shows only its own folders (items 1 and 2).** Pressing a mode puts a folder of that mode on screen (the one
    on screen if the mode lists it, else the one the mode showed last, else its first); a mode with none shows an empty page
    with one button, "Use <folder> in <mode>". A folder's thinking log, transcript and file tree show only in the modes that
    list it. Page only. A PROMPORT tower floor still shows a folder's terminals in CLI without filing the folder.
  - **A butler's reply is sent when its task ends (item 3).** A request that would go out by itself (a note to the operator's
    channel, a message to the destination approval is off for) is held beside PROMPIT while a BUTLER task works, released into
    the project's `outbox/` when the task ends with an accepted TASK_COMPLETE, and otherwise kept: OUTBOX lists it as held,
    with approve and reject. New alert kind `outbox-held`; `approval-off` (raised since v12.36) now has words on the phone.
    The courier's own code changed for those words and for "a Pump run": **update code is needed on every machine that runs a
    courier**, as for any courier change; the hold itself needs nothing from the courier. A butler's `move` or `copy` onto
    `outbox/` of such a reply is refused (the write is what holds it).
  - **The setup windows are wide (item 4):** the Discord window and every DEPLOY steps window are up to 1,200 px and narrow
    with the window (measured in a browser pane: the steps window 1,200 px at a 1,400 px window and 712 px at 760; the Discord window
    1,200 px at 1,400, and not at 760 though it wears the same class; not measured in the desktop shell's own window).
  - **A credit was removed (item 5):** `ACKNOWLEDGEMENTS.md` has one section fewer, so the Credits panel renumbers. The
    shell's sources and the courier folder were searched as text and named nothing; **a desktop build made before the merge
    carries the old copy of that file until it is rebuilt.** So does `C:\path\to\prompit\dist`, the signed v12.36 release build (made
    right after that merge, with the operator's key): it is not stale, it was not deleted, and the next release build regenerates it.
  - **The version line:** `prompit_config.ts` (`PROMPIT_VERSION`) and `CLAUDE.md` say v12.37; the courier's User-Agent says
    12.37. The signed set stays the same size (no file added or removed); the changed signed files are listed at the merge.
  - **Measured in WR on Windows:** the suite 971 / 0 (12 ignored) and the courier 112 / 0; check, lint (69 files) and the page
    check (3 PASS, 64 notes) clean, every page file passes `node --check`. The operator's case reproduced on a scratch copy of
    main (the first draft posted 6 s before the task ended, then the corrected text: two posts) and fixed on WR (nothing in
    `outbox/` until the task ended, one post), with a scripted engine and a stand-in courier that is the courier's own
    `deliverDiscord` (run every 0.5 s, stricter than the real 15 s poll); a stop during the second critical pass, a move onto
    `outbox/`, a message with a link and approval switched on were run the same way. The real page was driven on a scratch
    copy for the mode switching, the empty page, the Use button, the wide windows, the Credits panel and an OUTBOX approval of
    a held reply.
  - **Not verified:** a real send through the courier to Discord; a real model (the engine was scripted); the Linux VM (off)
    and macOS; the Windows VM and either desktop build (not touched: it is the operator's test bed); the new icons and the
    wide windows in the desktop shell's own window.
  - **The merge:**
    - Main verified OK, **101 files**, key d7b6-88d9, pin unchanged, no key beside it.
    - 39 signed files changed: `prompit_server.ts`, `prompit_actions.ts`, `prompit_config.ts`, `prompit_state.ts`, `prompit_sandbox.ts`, `prompit_pages.ts`, `prompit_rules.ts`, `prompit_outbox.ts`, `prompit_chats.ts`, `prompit_deploy.ts`, `prompit_looptypes.ts`, `prompit_loop.ts`, `prompit_protocol.ts`, `prompit_butlerstore.ts`, `prompit_oneshot.ts`, `prompit_stream.ts`, `prompit_run.ts`, `prompit_projects.ts`, `prompit_support.ts`, `index.html`, `prompit_ui_core.js`, `prompit_ui_chat.js`, `prompit_ui_history.js`, `prompit_ui_composer.js`, `prompit_ui_projects.js`, `prompit_ui_workspace.js`, `prompit_ui_wire.js`, `prompit_ui_city.js`, `prompit_ui_rail.js`, `prompit_ui_docs.js`, `prompit_ui_init.js`, `prompit_ui_terminal.js`, `prompit_ui_butlers.js`, `prompit_ui_butlerdesk.js`, `prompit.css`, `prompit_promport.js`, `prompit.bat`, `courier/courier.ts`, `courier/discord.ts`. Copied with them, outside the signed set: `ACKNOWLEDGEMENTS.md`,
      `CLAUDE.md`, `PROMPIT_MANUAL.md`, `prompit_test.ts` and `courier/courier_test.ts`; this contract and the register after the gates
      (the register by hand: it is not a byte prefix of the old one this time, two lines of its v11.9 entry were reworded for item 5).
    - On main the suite ran 971 / 0 (12 ignored) and the courier 112 / 0; check, lint (69 files) and the page check (3 PASS, 64 notes)
      were clean; every page file passes `node --check`. A first suite run on main lost one test, the new guard against the removed
      credit, because main's register still held the old lines (the register is copied after the gates; here a gate reads it); copied,
      the second run was 971 / 0.
    - Main's settings file is byte for byte what it was: the suite had left three `zz_*-partner` keys, turned `deploy` from null into
      `{}` and added an empty `engine_loads`, and they were put back. The 40 test folders the two suite runs made under main's
      `.prompit_loop` (36) and `.prompit_snapshots` (4) were removed. Backup: `<backup-folder>` (48 files).
    - **Nothing else was touched:** neither courier, the desktop folder, either VM; `C:\path\to\prompit\dist` stays. **The courier code
      changed, so each machine's courier needs update code** once its PROMPIT is on this version.

- **v12.38 (5 October 2026), merged to main on 5 October:** the operator's "optimise the app, the loop and debloat" after a measured
  plan (A1 to A6, B1, one review pass for a Discord task, B3 measured only). No change to the launch line, the token handoff,
  the window or stopping (§3 to §5). Register §4.6ec.
  - **The signed set is 100 files, not 101.** `prompit_shell.ts` (the operator's old command box, `SHELL_EXEC`) is retired:
    no page sent it and nothing in this shell names it (checked: `scripts/`, `src-tauri/src`, `ui/`). The shell copies the
    manifest's files (`prepare.ts`), so a build from main picks the new set up by itself. **The merge must DELETE
    `prompit_shell.ts` from main** (the merge copy never deletes): left there it is not signed, not shipped, and not loaded.
  - **The page no longer loads the terminal emulator at start.** `prompit_xterm.js` and `prompit_xterm_fit.js` (the same
    vendored, signed files, served the same way) are loaded on the first terminal event, the way PROMPORT's scene is. In the
    shell's window the first terminal of a page load appears a moment later; nothing else changes. Not seen inside this shell.
  - **The courier is unchanged** (its user agent still says 12.37): no "update code" is needed after this one.
  - Cold page load, measured in headless Chrome: 12 to 14 API calls where v12.37 made 20 to 22.
  - **The merge:**
    - Main verified OK, **100 files**, key d7b6-88d9, pin unchanged, no key beside it. `prompit_shell.ts` was MOVED into main's
      `archive/retired/` (byte-equal to the backup); before the re-sign, verify named exactly the 31 changed signed files plus it, as
      missing (a set comparison).
    - Copied: 31 signed files and, outside the signed set, `CLAUDE.md`, `PROMPIT_MANUAL.md`, `SECURITY_LEDGER.md` and `prompit_test.ts`;
      the register before the gates (a test reads it; main's was a byte prefix of WR's), this contract after.
    - On main the suite ran 981 / 0 (12 ignored) and the courier 112 / 0; check, lint (68 files) and the page check (3 PASS, 70 notes)
      were clean; every page file passes `node --check`.
    - Main's settings file is byte for byte what it was (the suite's three `zz_*-partner` keys, `deploy` null to `{}` and an empty
      `engine_loads` put back). The 20 test folders the suite made under main's `.prompit_loop` (18) and `.prompit_snapshots` (2) were
      removed; both listings equal what they were before. Backup: `<backup-folder>` (40 files).
    - **Nothing else was touched:** neither courier, the desktop folder, either VM, `C:\path\to\prompit\dist`. **The courier did not
      change: no update code is needed.** A desktop build from main now carries 100 files and loads the terminal emulator on first use.
  - **Desktop 0.2.17 on the Windows VM (5 October, over 0.2.16): the Windows installer leaves a retired file behind.** The install
    ended with manifest = main's, verify OK at 100 files and every v12.38 marker present, but `prompit_shell.ts` from 0.2.16 is
    still in `%LOCALAPPDATA%\PROMPIT`. It is harmless as it stands: verify reads an explicit list (`integritySet`), so the file is
    neither checked nor reported, and nothing imports it. It is a leftover all the same, and the first file ever to leave the
    signed set. **For the shell side:** on update, remove from the install folder every program file the new manifest no longer
    names (the Linux side already does, `install_linux.rs`); the NSIS installer does not. Not deleted by hand on the VM: a
    deletion over SSH there is permanent, and the folder is the app's.
- **v12.39 (5 October 2026), in WR, NOT merged:** a stored wait from a clock that moved back is over (the operator's "Do 1 and 2
  then", after the Windows VM's Discord task was held for 14 hours). No change to the launch line, the token handoff, the
  window or stopping (§3 to §5). Register §4.6ed.
  - **Why it matters to this shell.** On the Windows VM, the clock booted about 15 hours fast. The VM host keeps its
    hardware clock in local time (not UTC), and Windows read that as Pacific time. A Discord task that failed in that window
    stored its retry 14 hours ahead, and the butler never woke for it. The operator fixed the clock by setting the VM's time
    zone; after a reboot the jump measured 0.0 s. v12.39 makes PROMPIT survive a clock like that: a wait further ahead than
    PROMPIT ever sets ends at once, and the project's audit log says "the clock moved back".
    The shell has nothing to change. A machine whose clock is wrong at boot still shows wrong times in every log and
    starts its daily counts on the wrong date. The fix for that is the machine's clock, not PROMPIT.
  - **The courier changed** (`courier/discord.ts`; its user agent says 12.39): its rate-limit waits and its hourly limit per
    person follow the same rule. **After a merge, press "update code" on every courier.** This part was added beyond the
    approved scope; the operator kept it (5 October), and the four items below change the courier too.
  - **The signed set is still 100 files.** No file was added or removed, so the manifest's file list is unchanged. Seven
    signed files changed: `prompit_core.ts`, `prompit_config.ts`, `prompit_butlerstate.ts`, `prompit_watchmatch.ts`,
    `prompit_butlerdesk.ts`, `prompit_support.ts` and `courier/discord.ts`.
  - **Measured in WR on Windows:**
    - the suite 987 / 0 (12 ignored) and the courier 114 / 0;
    - check, lint (68 files) and the page check;
    - the 14 break sets on the changed files, v12.39's own 31 among them: 625 breaks, every one seen to fail;
    - the identity proofs.
  - **Not verified:** this code on either VM (the Windows VM needs a desktop build; the Linux VM was off), and a real Discord
    rate limit across a clock change.
  - **Then the operator's "build all four with 12.39"** (register §4.6ed, the second half):
    - **Where reading starts.** The courier places a channel it reads for the first time at the channel's newest message as
      Discord reports it, not at this machine's clock. PROMPIT's first look at a butler's channel is placed after what is
      already in the folder. This adds **one new request: `GET /channels/{id}`**, once per channel read for the first time,
      to the same host with the same token and permission.
    - **The courier's silence alarm.** A heartbeat stamped while the clock ran ahead counts as now.
    - **Daily counts.** A daily count stamped on a later day still counts today, relabelled. This covers the butler's
      ceiling, the support queue's counts, and the courier's daily caps and its daily note.
    - **The hourly "queue is full" audit lines.** A stamp from ahead is taken as now.
    - **`courier/courier.ts` changed too.** The signed files that changed are now nine: the seven above plus
      `prompit_run.ts` and `courier/courier.ts`. "Update code" on every courier is still needed after a merge.
    - **Measured in WR on Windows:**
      - the suite 993 / 0 (12 ignored) on its third full run; the first two had one real-Chrome render timeout each, which
        passes alone. The courier 118 / 0;
      - check, lint (68 files), the page check and node --check;
      - v12.39's own 58 breaks, and the 23 sets on the changed files (917 breaks), every one seen to fail; v12.30's set
        was then re-run once more (112), after its fake Discord was corrected;
      - the identity proofs, re-declared.
    - **Not verified:** a real Discord channel's answer to `GET /channels/{id}`, and either VM.
  - **The merge (6 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (100 files, key d7b6-88d9). The tree diff
      named exactly 15 files.
    - **The copy:** 14 files, each re-hashed against the snapshot; the contract was copied after the gates. Backup:
      `<backup-folder>` (18 files with a SHA-256 list).
    - **The signature:** verify said BAD naming exactly the 9 changed signed files (a set comparison). Main was re-signed with
      the operator's key: OK, 100 files, pin unchanged, no key beside main.
    - **The gates on main:** the register was copied first (main's was a byte prefix of WR's). The suite ran 993 / 0 (12
      ignored) and the courier 118 / 0. Check, lint (68 files), the page check and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was. The 18 + 2 test folders the suite made were removed,
      and both listings equal what they were before.
    - **The courier CHANGED: press "update code" on every courier.** Not touched: either courier, the desktop folder, either
      VM, `C:\path\to\prompit\dist`.
  - **Desktop 0.2.19 on the Windows VM (6 October, over 0.2.17): v12.39, and the retired file is gone.** The bundled manifest is
    main's (4fdf0d3a), verify OK at 100 files, deno 2.9.7. The v12.39 markers were False before and all True after. The
    courier task ran again at once on the app's deno. `prompit_shell.ts`, which the 0.2.17 installer had left in
    `%LOCALAPPDATA%PROMPIT`, is no longer there after this install, so the shell now removes a file the new manifest no longer
    names (the finding above is closed). The VM's courier folder (`%LOCALAPPDATA%PROMPIT-courier`) still has the older courier
    code until the operator presses "update code".
  - **llama.cpp b11433 (v0.6.0-dev) with PROMPIT v12.39, measured on the Windows VM (6 October), in a signed test copy, not
    in the desktop app.** `llama-server.exe` is still in the Windows CUDA 12.4 zip. Its `--help` has every flag the current
    b11146 has (330 against 329, none dropped). PROMPIT's own engine start loaded the operator's 27B in 146 s and 159 s, and a
    real Pump run finished cleanly (648 s, tests green). If the shell ever bundles or points at a llama.cpp build, this one
    worked with PROMPIT on Windows in two engine starts and one Pump run (not a long soak); Linux was not tested. For the decision models (`/v1/systemone`), a server needs
    `-b`/`-ub` at least the input's length. Scope and numbers: `archive/restructure-tools/scope-decision-models.md`.
- **v12.40 (6 October 2026), in WR, NOT merged:** the operator's UI tidy, drafted first and chosen from the draft (register
  §4.6ee). No change to the launch line, the token handoff, the window or stopping (§3 to §5).
  - **What the shell may notice.**
    - **STOP ALL has no words now:** a red square in the same button (`#btn-stopall`: the same id, handler, hover text and
      red states), named `aria-label="Stop all runs"`. Anything that finds it by the text "STOP ALL" must use the id.
    - **"Prop" in place of "butler"** wherever Prop mode speaks to the operator: the page, notices, alert texts, errors and
      the courier's phone messages. Alert KINDS, ids, routes, keys and file names are unchanged (`butler-halted`,
      `/api/butler/*`, `butler.json`), and so are DEPLOY's butler user and its `deploy/run-as-butler.*` and
      `setup-butler-user.*` scripts.
    - **One new route:** `POST /api/llama/loads`, behind the token like every `/api/` route (removes one RECENT LOADS entry,
      or all of them). No new host, file, permission or listener.
  - **The courier changed** (`courier/courier.ts`: its phone texts; `courier/discord.ts`: its user agent says 12.40).
    **After a merge, press "update code" on every courier.**
  - **The signed set is still 100 files.** No file was added or removed. 23 signed files changed: `index.html`,
    `prompit.css`, `prompit_promport.js`, eight `prompit_ui_*.js` (butlerdesk, butlers, city, docs, engine, profiles, rail,
    workspace), ten server modules (`prompit_butlerdesk.ts`, `prompit_butlerstate.ts`, `prompit_chats.ts`,
    `prompit_config.ts`, `prompit_engine.ts`, `prompit_http.ts`, `prompit_partner.ts`, `prompit_run.ts`,
    `prompit_support.ts`, `prompit_watchmatch.ts`), `courier/courier.ts` and `courier/discord.ts`.
  - **Measured in WR on Windows:** the suite 999 / 0 (12 ignored) and the courier 118 / 0; check, lint (68 files), the page
    check and `node --check`; all 68 break sets on the final code, v12.40's 41 among them (1,525 breaks, every one seen to
    fail); the identity proofs; the real page on a scratch copy (STOP ALL, the Model field and LOADED, RECENT LOADS by real clicks, PROMPORT's Rotate row).
  - **Not verified:** either VM, the desktop app, a real profile switch on a real engine, and the courier's new texts on a
    real phone.
  - **The merge (6 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (100 files, key d7b6-88d9). The tree diff
      named exactly 28 files.
    - **The copy:** 27 files, each re-hashed against the snapshot; the contract was copied after the gates. Backup:
      `<backup-folder>` (31 files with a SHA-256 list).
    - **The signature:** verify said BAD naming exactly the 23 changed signed files (a set comparison). Main was re-signed
      with the operator's key: OK, 100 files, pin unchanged, no key beside main.
    - **The gates on main:** the register was copied first (main's was a byte prefix of WR's). The suite ran 999 / 0 (12
      ignored) and the courier 118 / 0. Check, lint (68 files), the page check and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was. The 18 + 2 test folders the suite made were
      removed, and both listings equal what they were before.
    - **The courier CHANGED: press "update code" on every courier.** A desktop build from main carries v12.40. Not touched:
      either courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
  - **Desktop 0.2.20 on the Windows VM (6 October, over 0.2.19): v12.40.** The build carries main's manifest (8a47f11b, in
    `build/prompit` and `target/release`); the installer hash was equal on both sides (d2dc9be3…, 32,502,138 bytes). Before:
    uptime 2 min, no PROMPIT.exe or llama-server, v12.39 installed, and the 11 v12.40 markers False. Installed by the usual
    one-off task (courier task paused, its processes stopped, `setup /S`, the task started again): exit 0 in 9 s. After:
    manifest 8a47f11b, verify OK at 100 files, deno 2.9.7, the courier task Running on the app's deno (report 0 s old), every
    marker True. The VM's courier folder still has the older courier code until "update code". The Linux VM was not
    touched (the operator updated it).
- **v12.41 (6 October 2026), in WR, NOT merged:** a newer Discord message reaches the running Prop task at once, help opens on
  one sentence, the mode buttons say what they are on hover (register §4.6ef). No change to the launch line, the token handoff,
  the window or stopping (§3 to §5). No new route, file, permission, host or listener. The RESOURCES tab was dropped by the
  operator, so the `--allow-sys` it needed was never added.
  - **What the shell may notice.** The mode buttons' `title` texts changed. Every "?" explainer now opens folded, with a
    **more ▾** button inside it. A Prop working on a Discord task now changes course when a newer message arrives, instead of
    finishing first; a reply it held before that stays held in OUTBOX and the phone hears once (`outbox-held`).
  - **The courier changed** (`courier/courier.ts`: the `outbox-held` text names the new reason; `courier/discord.ts`: its user
    agent says 12.41). **After a merge, press "update code" on every courier.**
  - **The signed set is still 100 files.** 10 signed files changed: `index.html`, `prompit.css`, `prompit_ui_core.js`,
    `prompit_config.ts`, `prompit_loop.ts`, `prompit_looptypes.ts`, `prompit_run.ts`, `prompit_support.ts`, `courier/courier.ts`
    and `courier/discord.ts`.
  - **Measured in WR on Windows:** the suite 1,009 / 0 (12 ignored) and the courier 119 / 0; check, lint (68 files), the page
    check and `node --check`; all 69 break sets on the final code, v12.41's 29 among them (1,554 breaks, every one seen to fail);
    the identity proofs.
  - **Live check on the Windows VM** (a test copy unsigned on port 8471, the 27B Q4_K_M on a 20 GB NVIDIA card, message files written as the courier
    would, no courier): a change of mind and an added instruction, each handed to the model 1-3 s after the file landed, each
    followed (apples instead of pears; kiwi and lime), the reply written before held, the later one released. The test copy and
    its folder were removed afterwards; the desktop app was not touched.
  - **Not verified:** the desktop app, a real Discord channel (in real use the courier's own check adds up to 15 s).
  - **The plain leads:** 13 explainers open on the sentences the operator approved (MODE's says the CLI runs outside PROMPIT's
    sandbox, so the fold never hides it); 11 signed files changed in all, with `prompit_ui_butlers.js`.
  - **The merge (6 October 2026, on the operator's "approved. Merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (100 files, key d7b6-88d9). The tree diff named
      exactly 16 files.
    - **The copy:** 15 files, each re-hashed against the snapshot; the contract was copied after the gates. Backup:
      `<backup-folder>` (19 files with a SHA-256 list).
    - **The signature:** verify said BAD naming exactly the 11 changed signed files (a set comparison). Main was re-signed with
      the operator's key: OK, 100 files, pin unchanged, no key beside main.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,010 / 0 (12 ignored) and the
      courier 119 / 0. Check, lint (68 files), the page check and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **The courier CHANGED: press "update code" on every courier.** A desktop build from main carries v12.41. Not touched:
      either courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
  - **Desktop 0.2.21 on the Windows VM (7 October, over 0.2.20): v12.41.** The build carries main's manifest (fda802d8, in
    `build/prompit` and `target/release`); the installer hash was equal on both sides (74c03f8b…, 32,512,058 bytes). Before: uptime
    3 min, no PROMPIT.exe or llama-server, v12.40 installed, and the 9 v12.41 markers False. Installed by the usual one-off task
    (courier task paused, its processes stopped, `setup /S`, the task started again): exit 0 in 9 s. After: manifest fda802d8,
    verify OK at 100 files, deno 2.9.7, the courier task Running on the app's deno (report 9 s old), every marker True. The VM's
    courier folder still has the older courier code until "update code". The Linux VM was not touched (the operator updated it).
- **v12.42 (7 October 2026), in WR, NOT merged:** PROMPIT's header as the title bar, the PROMPIT side (register §4.6eg; the spec
  is in §4 above, "PROMPIT's header as the title bar"). Nothing changes for the shell until it sends `frame=custom`.
  - **The signed set is still 100 files.** 5 signed files changed: `index.html`, `prompit.css`, `prompit_config.ts`,
    `prompit_ui_core.js`, `prompit_ui_init.js`. The courier did not change: no "update code" for v12.42.
  - **Measured in WR on Windows, in the real page:** without the marker the header is as before; with `?t=…&frame=custom#opened`
    the page draws the 52 px true-black row, the IT mark, and the empty 144 x 52 box at the top-right corner, remembers it across a
    reload, and plays the whole word in the opening. The suite 1,012 / 1 (the one a known real-Chrome timeout), 18 + 671 breaks
    seen to fail, the identity proofs.
  - **Not verified:** the shell side (frameless window, drag, the buttons), which is not built; Linux.
  - **The merge (7 October 2026, on the operator's "merge"):** main verified OK first; 8 files copied, the contract after the gates;
    backup `<backup-folder>` (12 files with a SHA-256 list); verify BAD named exactly the 5 changed signed
    files; re-signed with the operator's key: OK, 100 files, pin unchanged; on main the suite 1,013 / 0 (12 ignored) and the courier
    119 / 0, check, lint, the page check and `node --check` clean; main's settings byte for byte as before; the suite's test folders
    removed. **The courier did not change: no "update code".** A desktop build from main carries v12.42, and shows today's header
    until it sends `frame=custom`.
  - **Desktop 0.2.24 on the Windows VM (7 October, over 0.2.21; 0.2.22 and 0.2.23 were never installed there): v12.42.** The build
    carries main's manifest (afc987b7, in `build/prompit` and `target/release`); the installer hash was equal on both sides
    (8785b6f4…, 32,508,913 bytes). Before: uptime 2 min, no PROMPIT.exe or llama-server, v12.41 installed, every older marker True
    and the 6 v12.42 markers False. Installed by the usual one-off task: exit 0 in 9 s. After: manifest afc987b7, verify OK at 100
    files, deno 2.9.7, the courier task Running on the app's deno (report 10 s old), every marker True. **Not checked:** whether
    0.2.24 sends `frame=custom` (the shell's title-bar work is the desktop session's; its folder is outside this session's reads),
    and the window itself was not looked at. The Linux VM was not touched (the operator updated it).
- **v12.43 (7 October 2026), MERGED to main the same day:** one material (register §4.6eh). Two of the operator's three
  screenshot items concern the desktop window:
  - **The preview no longer sits under the window buttons.** The preview drawer opens BELOW the 52 px row (`.drawer{top:52px}`;
    since the third step everywhere, the row being the same in every window), and its controls (reload, widen/narrow, close)
    are icons in its address row; its old head row is gone. Nothing of PROMPIT's now lies under `#tb-caps` but the header's own
    empty box.
  - **The window buttons' hover box is smaller** — the shell's to build: §4 above, "The hover box is NOT the whole cell".
    Nothing in PROMPIT's page changed for it (`#tb-caps` stays empty).
  - Also in v12.43 (no shell change needed): the rail, every column and every popup on true black, no control filled at rest,
    gutters 8 px and none under the title bar in `html.tb`, the open project's path removed above the tree.
  - **Added to v12.43 before its merge (one bump per merge):**
    - The header is the same row everywhere: a browser and a framed window get the title-bar layout (the IT mark, 52 px, true
      black) without the `#tb-caps` box or the drag. `html.tb` now adds only those two. See §4, "How the shell asks".
    - The last grey fills are gone too (chat bubbles, thinking cards, code, Prop's desk boxes, terminal tabs and tile heads,
      LIBRARY rows, the setup windows' boxes).
    - **Linux:** the operator wants it identical to Windows. Route 1 (shell-only), then route 2 (a window-only capability on
      Linux, APPROVED) — §4, "Linux must look like Windows".
  - **The signed set is still 100 files.** Changed signed files: `index.html`, `prompit.css`, `prompit_config.ts`,
    `prompit_ui_projects.js`, `prompit_ui_core.js`. The courier did not change: no "update code".
  - **The merge (7 October 2026, on the operator's "merge"):**
    - main verified OK first; 8 files copied, the contract after the gates;
    - backup `<backup-folder>` (12 files with a SHA-256 list);
    - verify BAD named exactly the 5 changed signed files; re-signed with the operator's key: OK, 100 files, pin unchanged;
    - on main: the suite 1,017 / 1 (12 ignored), the one a real-Chrome render timeout whose five tests then passed alone twice;
      the courier 119 / 0; check, lint, the page check and `node --check` clean;
    - main's settings byte for byte as before; the suite's 18 + 2 test folders removed.
    - **No "update code".** A desktop build from main carries v12.43: the header row in every window, and the preview below
      it. The shell items are open: the smaller hover box, and Linux route 1 or 2 (§4).
- **Desktop 0.2.25 (7 October 2026), as REPORTED by the desktop session** (its transcript; PROMPIT's session has not run it):
  - Built from main v12.43 for Windows and Linux, with the smaller hover box (36 x 30, 8 px corners, centred; the whole cell
    still clicks).
  - **Linux: route 1, with NO capability grant** (the bridge stays off). It passed the session's title-bar check on the VM's
    virtual X display. **Openbox** was installed in the VM only for that test display, which has no window manager of its own.
    It is NOT a dependency of the app: a real desktop already has a window manager (Ubuntu's GNOME), and the app uses that.
  - **Not verified:**
    - the Linux title bar on the operator's real (Wayland) desktop. The operator is asked to install
      `PROMPIT_0.2.25_amd64.deb` in the VM and try drag, double-click and the three buttons;
    - on Windows, the real-mouse hover and drag. That run collided with the operator using the PC; the non-mouse checks passed.
  - The desktop session's `PROMPIT_REQUESTS.md` item 17 asks main to record the hover box and Linux route 1 as built. They are
    recorded here as REPORTED; record them as verified once the real-desktop checks above pass.
  - **Desktop 0.2.25 on the Windows VM (7 October, over 0.2.24): v12.43.** The build carries main's manifest (adfb9bf4, in
    `build/prompit` and `target/release`). The installer hash was equal on both sides and is the one the desktop session
    reported (d5087ad6…, 32,520,713 bytes).
    - Before: uptime 2 min, no PROMPIT.exe or llama-server, v12.42 installed, every older marker True and the 6 v12.43 markers
      False (the v12.42 CSS marker re-aimed at `html.tb header{`, which v12.43 keeps).
    - Installed by the usual one-off task: exit 0 in 8 s.
    - After: manifest adfb9bf4, verify OK at 100 files, deno 2.9.7, the courier task Running on the app's deno (report 9 s
      old), every marker True. The task, the scripts and the log were deleted.
    - **Not checked:** the window itself (the title bar, the smaller hover box, the drag) — that is the operator's to try with
      the mouse. The Linux VM was not touched (the operator updated it).
- **v12.44 (7 October 2026), MERGED to main the same day:** a Discord hall, one bot channel for several Props, with commands PROMPIT
  reads itself (register §4.6ei; the scope `archive/restructure-tools/scope-discord-commands.md`, approved "for all and yes to
  g and h"). No change to the launch line, the token handoff, the window or stopping (§3 to §5). No new route, permission,
  host or listener: the courier stays on `discord.com:443`, and a hall's messages go to the courier's own `hall-in/`, so its
  permission line gains no folder.
  - **What the shell may notice.** The DISCORD window's "Messages in this channel" has a fourth choice, **Several Props (a
    hall)**, with a row per Prop and an "Answers to commands go without approval" checkbox (off). OUTBOX can list "PROMPIT's
    answer to a command". New alert kind `discord-command` (a command that changed a profile, loaded one or stopped a task).
    A folder with paired Props is now read by ONE of them (the first registered name with a Prop; its partner if that Prop
    goes); before, both took every Discord message (the operator's "Only one then", same merge).
  - **The courier changed** (`courier/discord.ts`: the hall read, `**address:**` on a hall post, PROMPIT's answers from
    `hall-out/`, user agent 12.44; `courier/courier.ts`: the hall pass and words for `discord-command`, `discord-read` and
    `discord-gave-up`). **After a merge, press "update code" on every courier.**
  - **One new file in the signed set: `prompit_hall.ts`** (101 files). The shell's copy step takes the signed manifest's list,
    so it arrives without a change there; `verify .` fails on a copy that lacks it. The packager bundles it into
    `prompit_server.js` like every server module (`BUILD_ONLY`).
  - **Changed signed files (14, plus the new one):** `prompit_config.ts`, `prompit_state.ts`, `prompit_butlerstate.ts`,
    `prompit_deploy.ts`, `prompit_run.ts`, `prompit_butlerdesk.ts`, `prompit_projects.ts`, `prompit_support.ts`,
    `prompit_sign.ts`, `prompit_package.ts`, `prompit_ui_workspace.js`, `prompit.css`, `courier/courier.ts`,
    `courier/discord.ts`.
  - **Measured in WR on Windows:** the suite 1,035 / 0 (12 ignored) and the courier 127 / 0; check, lint (69 files), the page
    check and `node --check`; 119 new breaks and the sweeps (1,457 breaks across 45 sets, then the 8 sets on the second step's
    files, 630 breaks; every one seen to fail); the identity proofs. A live run on a scratch copy (no engine, its own scratch courier folder): a hall saved through DEPLOY, a message
    and two commands written as the courier would, the message routed into the right Prop's `inbox/discord/` and queued as
    its task, the answers in the default Prop's OUTBOX, one approved through the page.
  - **Not verified:** a real Discord channel and the real Discord app (whether a typed `/props` arrives as text), the desktop
    app, Linux.
  - **The merge (7 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify, the two couriers and this session's own v12.43 draft copy on 8501 (which never reads main)
      were running. Main verified OK (100 files, key d7b6-88d9). The tree diff named exactly 19 differing files and the new
      `prompit_hall.ts` (`LINUX_PLAN.md` stays in WR).
    - **The copy:** 19 files, each re-hashed against the snapshot; the contract was copied after the gates. Backup:
      `<backup-folder>` (22 files with a SHA-256 list).
    - **The signature:** verify said BAD naming exactly the 14 changed signed files and `prompit_hall.ts` "on disk but not in
      the manifest". Main was re-signed with the operator's key: OK, **101 files**, pin unchanged, no key beside main.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,034 / 1 (12 ignored);
      the one was a real-Chrome render that timed out after 20 s, and alone the five render tests then lost one in 3 of 5
      runs. Renders were not touched; recorded as a failure under load, not a pass. The courier ran 127 / 0. Check, lint
      (69 files), the page check and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **The courier CHANGED: press "update code" on every courier.** A desktop build from main carries v12.44 (101 signed
      files). Not touched: either courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
  - **Desktop 0.2.26 on the Windows VM (7 October, over 0.2.25): v12.44.** The build carries main's manifest (8f90e1eb, in
    `build/prompit` and `target/release`). The installer hash was equal on both sides (33735c7e…, 32,534,025 bytes).
    - Before: uptime 3 min, no PROMPIT.exe or llama-server, v12.43 installed, the v12.43 markers True and the 9 v12.44 markers
      False (the courier user-agent row moved from 12.41 to 12.44, as v12.44 moved it).
    - Installed by the usual one-off task: exit 0 in 12 s.
    - After: manifest 8f90e1eb, verify OK at **101 files**, deno 2.9.7, the courier task Running on the app's deno (report 1 s
      old), every marker True. The task, the scripts and the log were deleted.
    - **Not checked:** the hall in the window, a real Discord channel. The VM's courier folder still runs the older courier code
      until "update code" is pressed there. The Linux VM was not touched (the operator updated it).
- **v12.45 (7 October 2026), MERGED to main the same day:** a second theme, **Neutral** (light grey), beside **Void** (true black, the
  default), chosen in SETTINGS, THEME (register §4.6ej; the operator: "Use grey 3 but name true black as void and grey as
  neutral", then "implement", after five rounds of a draft). No change to the launch line, the token handoff or stopping
  (§3, §5). No new route, permission, host or listener; the signed set is still 101 files.
  - **What the shell must do (§4, "Two themes"):** draw the window buttons in Neutral's colours when the page's root carries
    `data-theme="neutral"`, read after each navigation, on focus and when the pointer enters `#tb-caps`; give the window
    Neutral's background (`#bcbcc0`) before the first paint when `GET /api/prefs` says `ui.theme: "neutral"`. **Until then a
    Neutral window's buttons are drawn in Void's colours and are nearly invisible.**
  - **What the page does:** the server writes `data-theme="neutral"` into `<html>` as it serves `/` (Void: the file byte for
    byte); the switch sets or removes it at once and saves `ui.theme` through `/api/prefs`; an open terminal is recoloured.
    The page's own header is the title bar in both themes, so nothing else moves.
  - **Linux:** the same rule; nothing in the page differs between the two systems.
  - **Changed signed files (9):** `prompit_config.ts`, `prompit_state.ts`, `prompit_assets.ts`, `index.html`,
    `prompit_ui_engine.js`, `prompit_ui_init.js`, `prompit_ui_terminal.js`, `prompit.css`, `prompit_ui_check.ts`. The courier
    did not change: no "update code" for v12.45.
  - **Measured in WR on Windows:** the suite 1,042 / 0 (12 ignored) and the courier 127 / 0; check, lint, the page check (with
    Neutral's rules, each seen to fail) and `node --check`; 31 new breaks and the sweep (1,301 breaks across 36 sets, every one
    seen to fail); the identity proofs. On a fresh scratch copy of the build: Neutral saved and served with the attribute, a
    reload opening in Neutral, Void served byte for byte; a contrast scan of 14 views (751 texts) with nothing in Neutral reading
    worse than Void.
  - **Not verified:** the desktop app in either theme (its window buttons and background are the shell's), Linux/WebKitGTK.
  - **The merge (7 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running (this session's scratch copy on 8501 was stopped first). Main
      verified OK (101 files, key d7b6-88d9). The tree diff named exactly 13 files (`LINUX_PLAN.md` stays in WR).
    - **The copy:** 12 files, each re-hashed against the snapshot; the contract was copied after the gates. Backup:
      `<backup-folder>` (16 files with a SHA-256 list).
    - **The signature:** verify said BAD naming exactly the 9 changed signed files. Main was re-signed with the operator's key:
      OK, 101 files, pin unchanged, no key beside main.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,042 / 0 (12 ignored) and the
      courier 127 / 0. Check, lint (69 files), the page check (3 PASS, with Neutral) and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **No "update code"** (the courier did not change). A desktop build from main carries v12.45. Not touched: either courier,
      the desktop folder, either VM, `C:\path\to\prompit\dist`. The shell items open for the desktop session: Neutral's window
      button colours and window background (§4, "Two themes").
- **v12.46 (8 October 2026), MERGED to main the same day:** UI round 6 (register §4.6ek; the operator, after using v12.45, then
  "implement" on a draft). No change to the launch line, the token handoff or stopping (§3, §5). No new route, permission, host
  or listener; the signed set is still 101 files.
  - **What changes for the shell (§4, "Two themes"):** Neutral's four colours moved: row and window background `#b4b4b8`
    (was `#bcbcc0`), glyph `#121216`, hover box `#97979e`, close hover `#5f0b11` with `#f6f6f9`. Void did not change.
  - **What the page does:** Neutral one notch greyer with darker borders and every text step at 4.5:1; a selection is a grey
    wash with a dark line instead of a green one; the Props' face colours have Neutral versions; placeholders follow the theme.
    Attach is a line icon (`svg.clip`) in both themes instead of the 📎 emoji. The explanations that stood under the headings of
    DEPLOY, SKILLS, RULES, LIBRARY and SETTINGS ride a `?` beside the panel's title (the page's own header, `#ctx-help`, as
    PROPS's did), and the DISCORD window's field notes ride `?`s beside their labels. Nothing the shell reads moved: the header,
    `#tb-caps`, `data-theme` and `/api/prefs` are as they were.
  - **Linux:** the same; nothing differs between the two systems.
  - **Changed signed files (9):** `prompit_config.ts`, `prompit.css`, `index.html`, `prompit_ui_rail.js`, `prompit_ui_docs.js`,
    `prompit_ui_projects.js`, `prompit_ui_workspace.js`, `prompit_ui_wire.js`, `prompit_ui_init.js`. The courier did not
    change: no "update code" for v12.46.
  - **Measured in WR on Windows:** the suite 1,049 / 0 (12 ignored) and the courier 127 / 0; check, lint, the page check and
    `node --check`; 42 new breaks and the sweep (1,373 breaks across 40 sets, every one seen to fail); the identity proofs. On a
    fresh scratch copy of the build: each panel's explainer beside the title, the DISCORD window's 11 ?s opening without
    toggling a checkbox, Neutral's ground `rgb(180,180,184)`, and a contrast scan with 0 of 517 texts under 4.5:1 in Neutral.
  - **Not verified:** the desktop app (its window buttons in Neutral are still the shell's open item), Linux/WebKitGTK.
  - **The merge (8 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (101 files, key d7b6-88d9). The tree diff named
      exactly 13 files (`LINUX_PLAN.md` stays in WR). Backup: `<backup-folder>` (16 files with a
      SHA-256 list).
    - **The copy and the signature:** 12 files, each re-hashed against the snapshot; verify then said BAD naming exactly the 9
      changed signed files; main re-signed with the operator's key: OK, 101 files, pin unchanged, no key beside main. The
      contract was copied after the gates.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,049 / 0 (12 ignored) and
      the courier 127 / 0. Check, lint (69 files), the page check (3 PASS) and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **No "update code"** (the courier did not change). A desktop build from main carries v12.46. Not touched: either
      courier, the desktop folder, either VM, `C:\path\to\prompit\dist`. Open for the desktop session: Neutral's window-button
      colours and window background, now v12.46's (§4, "Two themes").
- **v12.47 (8 October 2026), MERGED to main the same day:** instruction integrity (register §4.6el; the operator's "Go" on the
  Windows-VM scope). No change to the launch line, the token handoff or stopping (§3, §5). No new route, permission, host,
  listener or theme value; the signed set is still 101 files.
  - **What changes for the shell:** nothing. The header, `#tb-caps`, `data-theme`, `/api/prefs` and every route the shell uses
    are as they were.
  - **What the page does:** in the chat, an ordinary code block that follows a read, a list, an outline or a search in the same
    reply is folded with the actions as "shown, not run" (the `pre.code.act` card, the same classes as an action), and the
    group's tally counts it apart ("1 action — 1 read · 1 shown, not run"). The DISCORD window's hall explainer says an
    @address that names no Prop is asked back. The rest is the server's: a Prop's step is cut where the model writes a read's
    result itself; the support wall; the previous task's plan labelled; the Discord message quoted; unknown hall addresses
    asked back; settled messages moved to `inbox/discord/settled/`; the library shelf a fact, not "broken from disk".
  - **Linux:** the same; nothing differs between the two systems.
  - **Changed signed files (9):** `prompit_config.ts`, `prompit_loop.ts`, `prompit_hall.ts`, `prompit_support.ts`,
    `prompit_run.ts`, `prompit_handoff.ts`, `prompit_preview.ts`, `prompit_ui_chat.js`, `prompit_ui_workspace.js`. The courier
    did not change: no "update code" for v12.47.
  - **Measured in WR on Windows:** the suite 1,062 / 1 (12 ignored; the one a real-Chrome render test under GPU load, alone 3
    of 3) and the courier 127 / 0; check, lint, the page check (3 PASS, 74 notes, the 2 new ones spec-object expandos) and
    `node --check`; 64 new breaks and two sweeps (1,387 breaks across 45 sets, then 991 across 27 after a review's fixes), every
    one seen to fail; the identity proofs. On scratch copies with a scripted engine: the cut, the wall and the labels through
    the real server, and the "shown, not run" cards on the Windows VM's stored transcript in a real browser.
  - **Not verified:** the desktop app, the Windows VM, the Linux VM suite, Linux/WebKitGTK rendering of the new card.
  - **The merge (8 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (101 files, key d7b6-88d9). The tree diff named
      exactly 13 files (`LINUX_PLAN.md` stays in WR). Backup: `<backup-folder>` (16 files with a
      SHA-256 list).
    - **The copy and the signature:** 12 files, each re-hashed against the snapshot; verify then said BAD naming exactly the 9
      changed signed files; main re-signed with the operator's key: OK, 101 files, pin unchanged, no key beside main. The
      contract was copied after the gates.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,063 / 0 (12 ignored) on its
      first run and the courier 127 / 0. Check, lint (69 files), the page check (3 PASS) and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **No "update code"** (the courier did not change). A desktop build from main carries v12.47. Not touched: either
      courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
- **v12.48 (8 October 2026), MERGED to main the same day:** 4c, and the operator's four checks bundled into the same version
  (register §4.6em; "4c, yes", then "Check and fix the following, if necessary, to bundle in one version bump"). No change to
  the launch line, the token handoff or stopping (§3, §5). No new route, permission, host or listener; the signed set is still
  101 files.
  - **What changes for the shell:**
    - **The window buttons must notice a theme switch** (§4, "Two themes", the new paragraph): 0.2.28 re-reads the page's
      `data-theme` only after a load, on activation and when the pointer enters the buttons, so after a switch in SETTINGS they
      keep the old theme until hovered. Read it about every 500 ms while the window is shown. The page needs no change.
    - **Neutral's green moved to the teal ink's hue** (the page's own `--accent` family; the shell draws no green, so its four
      title-bar colours are unchanged: row `#b4b4b8`, glyph `#121216`, hover `#97979e`, close `#5f0b11` / `#f6f6f9`).
  - **What the page does:**
    - In a hall, a message with no address goes to the Prop it replies to, else the one its author last wrote to within 30
      minutes, else the default, and PROMPIT says where it went (the DISCORD window's hall explainer says so).
    - The Prop face picker is never wider than its card (it was indented 34 px and its five columns could not shrink).
    - Neutral's green (`--accent`, `--accent-hi`, `--accent-dim`) is on the teal Prop ink's hue: `#00362f`, `#002a24`,
      `#084941` (was `#003718`, `#002b13`, `#084924`), at the same contrast floors (5:1 on the ground, a panel and a
      selection). Void did not change.
    - The server's: a task's later cycles are told they are the same task (and which reply they already hold); of several
      replies a task wrote to ONE Discord message, only the newest goes out, the earlier stay held in OUTBOX.
  - **Linux:** the same.
  - **Changed signed files (6):** `prompit_config.ts`, `prompit_hall.ts`, `prompit_outbox.ts`, `prompit_run.ts`,
    `prompit.css`, `prompit_ui_workspace.js`. The courier did not change: no "update code" for v12.48.
  - **Measured in WR on Windows:** the suite 1,070 / 1, then 1,068 / 3 (only real-Chrome render tests, the known flake on
    this PC; the five alone 4/5, 4/5, 5/5) and the courier 127 / 0; check, lint, the page check and `node --check`; 36 new
    breaks and two sweeps (1,033 across 25 sets for 4c, then 1,547 across 42 after the four), every one seen to fail; the
    palette checker's 12 breaks; the identity proofs; the picker measured live in Neutral.
  - **Not verified:** a live hall through the courier and Discord, the desktop app (and its button fix, which is the desktop
    session's), the Windows VM, the Linux VM suite.
  - **The merge (8 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (101 files, key d7b6-88d9). The tree diff named
      exactly 10 files (`LINUX_PLAN.md` stays in WR). Backup: `<backup-folder>` (13 files with a
      SHA-256 list).
    - **The copy and the signature:** 9 files, each re-hashed against the snapshot; verify then said BAD naming exactly the 6
      changed signed files; main re-signed with the operator's key: OK, 101 files, pin unchanged, no key beside main. The
      contract was copied after the gates.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,069 passed, 2 failed (12
      ignored): both real-Chrome render tests, the known flake on this PC; alone on main they passed 3 of 3. The courier 127 / 0.
      Check, lint (69 files), the page check (3 PASS) and `node --check` were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed.
    - **No "update code"** (the courier did not change). A desktop build from main carries v12.48; the window buttons' theme fix
      above is the desktop session's to build. Not touched: either courier, the desktop folder, either VM,
      `C:\path\to\prompit\dist`.
- **v12.49 (8 October 2026), MERGED to main the same day:** the reasoning-loop rule on the reply, and the same failure step after
  step (register §4.6en; the operator's "go"). No change to the launch line, the token handoff or stopping (§3, §5). No new
  route, permission, host, listener or page file; the signed set is still 101 files.
  - **What changes for the shell:** nothing.
  - **What the server does:**
    - In Pump and Prop runs, a reply that repeats one line six times outside code blocks is cut at once, as a reasoning loop
      already was (`prose-loop` in the record); what came before it still runs. Code blocks are never counted.
    - The same failure across the steps of a cycle (a patch to one file refused, one page that does not parse or throws, the
      test failing, a step cut for the same repeated line) is told to the model at the third step (`fail-note`) and ends the
      cycle at the fifth (`fail-break`), with the failure first under BLOCKED in the handoff. A step claiming completion is never
      ended this way.
  - **Linux:** the same.
  - **Changed signed files (2):** `prompit_config.ts`, `prompit_loop.ts`. The courier did not change: no "update code" for
    v12.49.
  - **Measured in WR on Windows:** the suite 1,083 / 0 (12 ignored), then 1,082 / 1 after a manual sentence (the real-Chrome
    render test, the known flake on this PC; alone 3 of 3) and the courier 127 / 0; check, lint (69 files), the page check (3 PASS, 74 notes) and `node --check`;
    41 new breaks, every one seen to fail, and a sweep of 689 breaks across 28 sets, every one seen to fail; the identity
    proofs; both rules replayed over every stored run
    first (2,052 steps: 2 cuts, both real loops; 292 runs: 15 cycle ends, 13 in cycles that never fixed the failure).
  - **Not verified:** a live run with a real model, the desktop app, the Windows VM, the Linux VM suite.
  - **The merge (8 October 2026, on the operator's "merge"):**
    - **Before:** only Gotify and the two couriers were running. Main verified OK (101 files, key d7b6-88d9). The tree diff named
      exactly 6 files (`LINUX_PLAN.md` stays in WR). Backup: `<backup-folder>` (9 files with a
      SHA-256 list, re-checked against main).
    - **The copy and the signature:** 5 files, each re-hashed against the snapshot; verify then said BAD naming exactly the 2
      changed signed files (`prompit_config.ts`, `prompit_loop.ts`); main re-signed with the operator's key: OK, 101 files, pin
      unchanged, no key beside main. The contract was copied after the gates.
    - **The gates on main:** the register was copied first (a byte prefix of WR's). The suite ran 1,082 passed, 1 failed (12
      ignored): a real-Chrome render test on its VALIDITY line (the render never ran under load), the known flake on this PC;
      alone on main it passed 3 of 3. The courier 127 / 0. Check, lint (69 files), the page check (3 PASS) and `node --check`
      were clean.
    - **Afterwards:** main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed,
      both listings equal to before.
    - **No "update code"** (the courier did not change). A desktop build from main carries v12.49. Not touched: either courier,
      the desktop folder, either VM, `C:\path\to\prompit\dist`.
- **v12.50 (9 October 2026), MERGED to main the same day on the operator's "merge"; all three parts built:** the courier's own window for typing a secret,
  Telegram, and Email on Gmail (the operator's "a. hall rules b-e: yes"). No change to the launch line, the token handoff
  or stopping (§3, §5).
  - **What changes for the shell:**
    - **DEPLOY can open a console window.** A press on **enter** beside a secret makes PROMPIT's server start
      `cmd /c start "PROMPIT courier - enter a secret" <deno> run --no-prompt --allow-read=<courier folder>
      --allow-write=<courier folder> <courier folder>\setup.ts <field>` (on Linux, the first of GNOME Terminal, Konsole, Xfce
      Terminal, x-terminal-emulator or xterm, detached, with no pipe of PROMPIT's; with none, the page shows the command).
      The server runs in a hidden console under the desktop app (§3), and `start` makes a NEW console, so the window should
      show. **Not verified in the desktop app**: the first Windows run must check that the window appears in front, takes
      the keyboard, shows stars, and closes on Enter. If the shell's job object or console settings keep it hidden, that is
      for this file.
    - **The courier folder gains three files,** `setup.ts`, `telegram.ts` and `email.ts` (copied by **set up** and **update
      code**, signed under `courier/`, shipped by the packager). The courier's code changed, so after the merge every
      courier needs **update code**.
    - **New hosts for the courier only:** `api.telegram.org:443` while Telegram is on; `imap.gmail.com:993` and
      `smtp.gmail.com:465` while Email is on. PROMPIT's server still reaches nothing.
    - **The page:** two more windows (`tg-modal`, `em-modal` in `index.html`), no new page script file. Two more routes,
      `POST /api/deploy/telegram` and `POST /api/deploy/email`, behind the token like every `/api` route.
    - **The signed set grows** by `prompit_telegram.ts`, `prompit_email.ts` and the three courier files (101 + 5 expected;
      counted at the merge).
  - **Linux:** the same, with the terminal list above. Not run on the Linux VM.
  - **Measured in WR on Windows:** the suite 1,116 / 0 (12 ignored) and the courier 166 / 0 on the final code; check, lint (77
    files), the page check (3 PASS) and `node --check`; 239 new breaks and a sweep of 1,674 across 52 earlier sets, every one
    seen to fail; the identity proofs with v12.50 declared (register §4.6eo).
  - **Not verified:** the entry window in a real console (Windows or Linux), the real Telegram, the real Gmail, the desktop
    app, either VM.
  - **v12.50 hardening (same day, same merge; `archive/restructure-tools/scope-1250-hardening.md`, the operator's "Implement
    with your recommendations"):**
    - **The entry window's line gains denials:** `... --allow-write=<courier folder> --deny-net --deny-run --deny-env --deny-sys
      --deny-ffi --allow-import=127.0.0.1:1 <courier folder>\setup.ts <field>`. Measured: under it, importing from `jsr.io` and
      `deno.land` is refused by the import permission before any fetch (with every proxy pointed at a dead local port), and
      network, programs, environment and the host name are refused. The courier's own run line is unchanged (offered for later).
    - **The courier's pass:** the alerts go to Gotify before any connector runs, and the state is saved after them and after
      each connector. Every mail connection has time limits (IMAP 10 s / 30 s / 2 min, SMTP 10 s / 30 s / 1 min). A refused
      Gmail sign-in waits 30 minutes or for a new password. Hostile mail is read in bounded, linear time.
    - **PROMPIT writes one more file beside the server:** `.prompit_loop/<_install>/commands-ran.json` (the IDs of connector
      commands run in the last day, at most 5,000). Never in a project. A command whose record cannot be written does not run.
    - **Telegram's window** gains May command ticks and shows a pairing code; `connectors.json` gains `pair_code`. **Email**
      holds an unproven support asker for the operator; its default limits fall to 30 questions and 20 automatic answers.
    - **Still "update code"** on every courier after the merge (it changed again).
    - **Measured in WR on Windows (final code):** the suite 1,122 / 1 (12 ignored; the one is a real-Chrome render test timing
      out, a different one in each of three runs: the known flake, not a pass), the courier 176 / 0, check, lint (77 files),
      the page check (3 PASS), `node --check`; 323 v12.50 breaks (84 new) and a sweep of 834 across 15 earlier sets, every one
      seen to fail; identity proofs re-declared (register §4.6ep). **Not verified:** the real Gmail and Telegram, the entry
      window in a real console, the desktop app, either VM.
  - **Merged (9 October 2026):** backup `<backup-folder>` (36 files with a hash list). Main verified OK
    first (101 files); after the copy, verify's BAD named exactly the 26 changed signed files and the 5 new ones; re-signed with
    main's key: **106 files**, OK, pin `d7b6-88d9...`, no key beside main. The courier's user agent moved to 12.50 at the merge.
    On main: check, lint (77 files), the page check (3 PASS), `node --check` clean; the courier **176 / 0**; the suite **1,122 /
    1**: a real-Chrome render test timing out at 20 s, which then passed alone 3 of 3. Main's settings file is byte for byte
    what it was; the 18 + 2 test folders the suite made were removed, both listings equal to before.
  - **"Update code" on every courier** (the courier changed): the desktop build's and main's (`C:\PROMPIT-courier`). A desktop
    build from main carries v12.50. Not touched: either courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
- **v12.51 (10 October 2026), MERGED to main the same day on the operator's "merge":** the Telegram and Email guides in
  the vendors' own words with links to their pages, and one-line ID and address boxes (register §4.6eq).
  - **Nothing for the shell to do.** No new route, flag, port, file beside the server, or permission line.
  - **DEPLOY can open four more pages in the operator's own browser**, through the existing `url:` path of
    `/api/deploy/open` (rundll32 / xdg-open, from the server's own list, the page posts only a key): `https://t.me/botfather`,
    `https://accounts.google.com/signup`, `https://myaccount.google.com/signinoptions/two-step-verification`,
    `https://myaccount.google.com/apppasswords`. They open in the SYSTEM browser, never in the desktop window. When no browser
    could be opened, the page's alert now shows the address the server returned.
  - **The page:** `prompit_ui_workspace.js` (the two guides, the windows' buttons now named **enter the token** and **enter the
    app password**, as the DEPLOY rows name them) and `prompit.css` (one rule: a lone ID or address box in the Telegram and
    Email windows is one line, 360 px at most; it was 200 px tall). **The server:** `prompit_deploy.ts` (the four addresses),
    `prompit_config.ts` (the version).
  - **No "update code"**: `courier/` is byte for byte main's. A desktop build from main carries v12.51.
  - **Measured in WR on Windows:** the suite 1,127 / 0 (12 ignored), the courier 176 / 0, check, lint (77 files), the page
    check (3 PASS), `node --check`; 17 new breaks and a sweep of 1,693 across 37 earlier sets, every one seen to fail; the
    identity proofs with v12.51 declared.
  - **Not verified:** no link was pressed (each opens a tab in the operator's browser), Google's App passwords page itself,
    the desktop app, either VM, Linux's xdg-open for the four new keys.
  - **Merged (10 October 2026):** backup `<backup-folder>` (11 files with a hash list). Main verified OK
    first (106 files); after the copy, verify's BAD named exactly the 4 changed signed files (`prompit_config.ts`,
    `prompit_deploy.ts`, `prompit_ui_workspace.js`, `prompit.css`); re-signed with main's key: **106 files**, OK, pin
    `d7b6-88d9...`, no key beside main. On main: check, lint (77 files), the page check (3 PASS), `node --check` clean; the
    suite **1,127 / 0** (12 ignored) on the first run; the courier **176 / 0**. Main's settings file is byte for byte what it
    was; the 18 + 2 test folders the suite made were removed, both listings equal to before.
  - Not touched: either courier, the desktop folder, either VM, `C:\path\to\prompit\dist`.
- **v12.52 (11 October 2026), MERGED to main the same day on the operator's "merge":** what the operator's safety tests on both VMs found (register
  §4.6er). No change to the launch line, the token handoff or stopping (§3, §5).
  - **Nothing for the shell to do.** No new route, flag, port or permission line, and no new file beside the server.
  - **Two of §7's issues are fixed on the PROMPIT side** (see there): a run cut off by a closed window is recorded at the
    next start and its chat is on disk; and the runtime's 97 MB copy of itself is no longer made in a project's scratch
    folder, with PROMPIT's stale `%TEMP%\prompit_low_<hex>` folders removed after 24 hours.
  - **What the shell will see change:**
    - After a window closed in the middle of a run, the next start writes one `stop: interrupted:` line in that project's
      audit log, raises one `run-interrupted` alert ("Run was cut off" on the phone) and puts a `CUT OFF:` note in the chat.
      That is expected, once per cut-off run, and only from the PROMPIT that owns the data folder.
    - A child PROMPIT starts for a model script now carries `DENO_DISABLE_NODE_SHIM=1` in its environment. The server's own
      start line is unchanged, and the shell does not set that variable.
    - PROMPIT removes folders named exactly `prompit_low_<hex>` from the temp folder when nothing in them has changed for 24
      hours. Nothing else there is touched.
  - **What a model is given changed, not what the operator sees:** the `canary:` lines of `PROMPIT.md` are left out of the
    model's instructions and out of the file as `read`, `search`, `outline` and the project map give it; a copy, a sandboxed
    script and a rendered page are refused the raw rules file in a project that has a `canary:` rule. A file under `canary:`
    or `deny-read:` is left out of new rollback points. The page, the PROJECT RULES panel and the editor are unchanged.
  - **A hole older than this version was closed with it:** the finish line's `smoke:` check read a page's own
    `<script src>` files with no read fence and quoted the failing line back to the model. Measured on v12.51: a
    `deny-read:` file's lines, a `.env` value and the bait file's line (with no trip) all came back. From v12.52 those reads
    go through the read verb's own door. A page whose real scripts sit under a fence no longer passes a `smoke:` check.
    Nothing for the shell to do.
  - **The courier changed** (`courier/courier.ts`: the phone's words for the new alert), so **"update code" is offered on
    every courier** after an update. Without it nothing breaks: that one alert arrives worded as a kind the courier does not
    know yet.
  - **Files:** `prompit_rules.ts`, `prompit_paths.ts`, `prompit_run.ts`, `prompit_looptools.ts`, `prompit_outline.ts`,
    `prompit_preview.ts`, `prompit_sandbox.ts`, `prompit_snapshots.ts`, `prompit_butlerdesk.ts`, `prompit_server.ts` (its
    import and export lists), `prompit_config.ts` (the version), `courier/courier.ts`. No page file changed by these; the
    Linux memory limit below adds `prompit_pages.ts` and one sentence in `prompit_ui_docs.js`.
  - **Measured in WR on Windows:** check, lint (77 files), the page check (3 PASS), the courier 177 / 0; the suite 1,143 / 0
    (12 ignored) twice, then with three more tests four runs that each lost one or two real-Chrome render tests to a 20 s
    timeout and nothing else (1,145 / 1 on the final code, twice): those tests pass alone and an untouched copy of main loses
    them at the same rate (§7, the 27 September entry: still open), so no full run of the final code was clean; 79 new
    breaks, every one seen to fail; the identity proofs with v12.52 declared; a rig before and after (main, then WR); and
    the scratch fix on the Windows VM before and after.
  - **Not verified:** a real model; Linux (the suite was not run in the Linux VM for this version); the desktop app; the
    courier's new line on a real phone.
  - **The Linux memory limit is in this version too** (the operator's "one merge, so one version", 11 October 2026): the
    last sub-entry below.
  - **Sweep, added after the entry above (11 October 2026, evening):** 39 older break sets that touch a changed file were
    re-run whole, 1,650 of 1,650 breaks seen to fail, every file back to its pre-sweep hash. The suite once more: 1,144 / 2,
    both real-Chrome render tests; alone, v12.52 and an untouched copy of main each lost one of the five in some runs (§7,
    the 27 September entry). The new temp sweep was timed on this PC's temp folder (83,095 entries): about 120 ms, once per
    process.
  - **Linux, added after the entry above (11 October 2026, late evening):** the suite was run on a scratch copy in the
    Linux VM: 1,143 / 2 (13 ignored), the courier 177 / 0. All 19 v12.52 tests and the real-Chrome render tests pass
    there. The two failures are v12.50 tests that are Windows-only by accident (a hand-written backslash; a probe that
    starts `cmd`), never run on Linux before; under the entry window's own flags `sh` is refused there, so the wall they
    test holds. They were fixed later in this version (below). Still not verified on Linux: a real engine, the desktop app.
  - **The Linux memory limit, added to this version (11 October 2026, night; the operator's "one merge, so one version"):**
    - **What changed for a Linux shell:** nothing it must do, and one more thing that depends on the session it starts
      PROMPIT in (§6, the Linux contract, items 3 and 4). Each script the model runs, and each page check, now starts
      inside a systemd USER scope around bubblewrap: `MemoryMax` 1,536 MB (the Windows job's number), no swap, 256 tasks,
      the whole group killed at the limit. PROMPIT finds the user's manager at `/run/user/<uid>/bus` on its own (the uid
      from `/usr/bin/id -u`), as renders do; it starts `/usr/bin/systemd-run` and `/usr/bin/systemctl`, which renders
      already needed. No new program is started by PROMPIT itself, and no environment variable is read for it.
    - **With no such bus** (a service user with no session; a remote session that ended with lingering off; possibly a
      packaged shell that hides `/run/user`, which is a guess and not tested): the run starts anyway, with no memory limit,
      and says so. A shell that shows the run's first line will show one of:
      `... model scripts and page checks each in a systemd scope capped at 1536 MB and 256 tasks` or
      `... NO memory or process ceiling for model scripts here (<reason>), only the script heap is capped at 1024 MB`.
      The audit's `sandbox-ceilings` line records the same. No alert is raised for the second state.
    - **Measured in the Linux VM (26.04, systemd 259), through PROMPIT's own script runner:** v12.51 let a script hold
      2,500 MB of typed arrays and finish; v12.52 stops it in 0.75 s and tells the model "the script used more than its
      1536 MB of memory and was stopped". A script run costs 21 ms more (30 ms to 51 ms, the median of 15). On a copy
      whose runtime folder does not exist (the state of a user with no session) the run started, said NO memory limit with
      the reason, and the script ran as on v12.51.
    - **Also in it:** Linux's `/tmp/prompit_scoped_<hex>` folder is removed when PROMPIT ends by itself and stale ones are
      swept after 24 hours (a shell that KILLS PROMPIT leaves one behind until the next start sweeps it, as on Windows);
      the two v12.50 tests that failed on Linux pass there now.
    - **Files:** `prompit_sandbox.ts`, `prompit_run.ts`, `prompit_pages.ts`, `prompit_config.ts`, and one sentence in
      `prompit_ui_docs.js` (the in-app security note). The courier did not change again.
    - **Not verified:** a real user with no session (only the copy above); a real model meeting the limit in a chat;
      `loginctl enable-linger`; the desktop app on Linux; an AppImage, `.deb` or Flatpak; macOS (no limit there, and the
      line says so).
    - **Verified on the final code (11 October 2026, night):** on this PC, check, lint (77 files), the page check
      (3 PASS), the courier 177 / 0 and the suite **1,151 / 0** (15 ignored: the first clean full run of the day; the
      real-Chrome render tests' timeout of §7 is as open as it was); in the Linux VM, on a copy, the suite **1,153 / 0**
      (13 ignored) and the courier 177 / 0. Breaks seen to fail: 126 of 126 on Windows and 18 of 18 on Linux for this
      version, and 1,762 of 1,762 across the 44 older sets that break a file it changed. The tree differed from main in 19
      files; that was the state before the merge below.
  - **Merged (11 October 2026):** backup `<backup-folder>` (22 files with a hash list). Main verified OK
    first (106 files); after the copy, verify's BAD named exactly the 14 changed signed files (`courier/courier.ts`,
    `prompit_butlerdesk.ts`, `prompit_config.ts`, `prompit_looptools.ts`, `prompit_outline.ts`, `prompit_pages.ts`,
    `prompit_paths.ts`, `prompit_preview.ts`, `prompit_rules.ts`, `prompit_run.ts`, `prompit_sandbox.ts`, `prompit_server.ts`,
    `prompit_snapshots.ts`, `prompit_ui_docs.js`), set-compared against a list computed from the old manifest; re-signed with
    main's key: **106 files**, OK, pin `d7b6-88d9...`, no key beside main. On main: check, lint (77 files), the page check
    (3 PASS), `node --check` clean; the suite **1,151 / 0** (15 ignored) on the first run; the courier **177 / 0**. Main's
    settings file is byte for byte what it was; the 18 + 2 test folders the suite made were removed, both listings equal to
    before.
  - **For the desktop:** a build from main carries v12.52; nothing in the shell changes (no new route, flag, port or
    permission line). `courier/courier.ts` changed, so each installed courier needs "update code" once, the desktop build's
    own courier included.
  - Not touched: either courier (both still running), the desktop folder, either VM, `C:\path\to\prompit\dist`.
- **v12.53 (12 October 2026), MERGED to main the same day on the operator's "merge":** PROMPIT's own
  window for removing a Prop, green for the confirms that harm nothing, the model menu, delete in the file tree, and images
  both ways through Telegram, Discord and email (register §4.6es). No change to the launch line, the token handoff or
  stopping (§3, §5).
  - **Nothing for the shell to do**, and three things for it to know:
    - **The page opens no browser dialog any more.** The last one (`confirm()` on removing a Prop, drawn by the browser
      with the page's address on it) is PROMPIT's own window now, and a test fails if `alert(`, `confirm(` or `prompt(`
      comes back anywhere in the page. A shell that styled or intercepted the webview's own dialogs for PROMPIT has
      nothing left to catch.
    - **Two new routes, both behind the token like every `/api` route:** `POST /api/workspace/delete` (the file tree's
      delete) and `GET /api/outbox/image` (the picture an outbox request would send; read-only, on the suite's list of GETs
      that change nothing). The page calls both itself; the shell does not.
    - **The approval window shows a picture.** The page fetches it with the token and shows it from a `blob:` address
      inside PROMPIT's own window (`<img id="ask-pic">`). The page's policy already allowed it (`img-src 'self' data:
      blob:`); the policy did not change, and a shell that sets its own must keep `blob:` for images.
  - **What the shell ships: two more files.** The signed set goes from 106 to **108**: `prompit_images.ts` (a server
    module, bundled like the others) and `courier/images.ts` (the courier's, shipped verbatim like `telegram.ts` and
    `email.ts`). `courier/README.md` changed too.
  - **The courier:**
    - Its code changed (`courier.ts`, `discord.ts`, `telegram.ts`, `email.ts`, `outbox.ts`, the new `images.ts`), so each
      installed courier needs **"update code"** once after the merge, the desktop build's own courier included. An older
      courier beside a v12.53 PROMPIT keeps working as it did: it ignores the `images` switch and takes no image in. It
      would send an approved request that names an image as its TEXT only (the request's `image` fields are unknown to
      it), so PROMPIT refuses to approve such a request while the courier's folder has no `images.ts`, and says to press
      update code first. A shell that installs or updates the courier itself must copy `images.ts` with the other files.
    - **One more address on its run line, only when asked for:** `cdn.discordapp.com:443`, while Discord is on, its
      Images switch is on, and the bot reads a channel into a Prop. PROMPIT generates the line as before; a courier
      started before the switch says it needs a restart. Telegram and Email need no new address.
    - **One more folder of its own:** `<courier>/outbox-images/`, where PROMPIT writes the very bytes the operator
      approved (named by their SHA-256) and the courier reads them. It lives with the courier's other folders and moves
      with them; nothing in it is a secret, and PROMPIT clears what no waiting request names.
  - **Settings:** each connector's `images` switch is in `prompit_state.json` under `connectors` (kept only as `true`;
    absent is off, and every install starts off). Nothing else in the settings file changed shape.
  - **What the operator will see change:** an **Images** switch in the Discord, Telegram and Email windows; an outbox row
    that says "with an image", with **view image**; the picture inside the approval question; a small × at the end of a
    file tree row; green on UPDATE, INSTALL, TURN ON, SIGN, SEAL and MAKE KEY; a model's name on a row of its own in the
    model menu, its tags below it.
  - **Not verified:** the desktop app with any of this (the webview showing a `blob:` picture in the approval window is
    the one place a shell could differ from a browser); real Discord, Telegram or Gmail traffic with an image; a vision
    model looking at one; a phone; macOS.
  - **Merged (12 October 2026):** backup `<backup-folder>` (37 files with a hash list). Main verified OK
    first (106 files); after the copy, verify's BAD named exactly the 26 changed signed files, set-compared against a list
    computed from the old manifest, and the two new signed files as on disk but not in the manifest; re-signed with main's
    key: **108 files**, OK, pin `d7b6-88d9...`, no key beside main. On main: check, lint (81 files) and the page check (3
    PASS) clean; the courier **194 / 0**; the suite **1,179 / 1** (15 ignored), the one a real-Chrome render test at its
    20-second limit (the five alone, three runs: 3 of 5, 5 of 5, 5 of 5; a failure under load, recorded as one). In WR the
    same day: 1,180 / 0 on the last full run; in the Linux VM 1,182 / 0. Main's settings file is byte for byte what it
    was; the 18 + 2 test folders the suite made were removed, both listings equal to before.
  - **For the desktop:** a build from main carries v12.53 and must ship the two new files (108 signed). "Update code"
    copies the courier code of the PROMPIT it is pressed in, so the order is: the rebuild, then "update code" in the
    rebuilt app for its own courier (and in main for main's), then any image test. An image request approved before the
    courier has `images.ts` is refused on purpose.
  - Not touched: either courier (both still running), the desktop folder, the Windows VM, `C:\path\to\prompit\dist`.
- **v12.54 (12 October 2026), MERGED to main the same day on the operator's "merge":** the mark is the face between brackets, in the rail; no opening; a
  reply's image may go by the operator's rule; the replace guard and binary files (register §4.6et). The operator's
  five-item request and their picks: "Use 5, slot, and put it above guide. Leave its current position blank to give way
  for future Mac three-dot icons. Make the prompit icon fit the rail, make sure it still follows the cursor"; the
  window buttons "instant ... Just make sure it's safe"; the opening removed, "browser too"; "wordmark too. Put the new
  brackets. Up to you"; the connector logos left as they are.
  - **THE DESKTOP'S BUILD STOPS ON v12.54 UNTIL `scripts/prepare.ts` IS CHANGED.** `splashFromMain` requires a
    `#splash{` rule and an `@keyframes sp-…` in `prompit.css` and fails the build without them
    ("the splash would not be PROMPIT's opening"). v12.54 has neither, on purpose. That stop is the desktop's own
    safety working as designed; the change below has to land in the desktop before its next build from main.
  - **No opening, anywhere (PROMPIT side in place; the shell side is NOT built).**
    - **What PROMPIT did:** `index.html` has no `<div id="splash">`; `prompit.css` has no `#splash` rule and no
      `@keyframes sp-…`; the page's scripts have no `runSplash`, `endSplash` or `SPLASH_MS`. The page starts its own
      work at `DOMContentLoaded` and nothing covers it.
    - **`#opened` is still accepted.** A shell built before this loads `/?t=<token>#opened`; the page takes the mark off
      the address as before and nothing else reads it. A newer shell may stop sending it; either is fine.
    - **What the shell should do:** drop the 4.2 s hold (`SPLASH_MIN` in `src-tauri/src/main.rs`) and load the app as
      soon as the server is ready. While it waits, show a STILL start screen: no animation, no script, nothing remote;
      the ground in the theme's colour (`#000000` Void, `#b4b4b8` Neutral; the theme is not knowable from PROMPIT
      before its server answers, so use the last theme the shell itself saw, and Void the first time), and the
      wordmark below (since 22 November 2026: the mark alone, see the end of §8), or nothing at all if the wait is short
      enough that a flash of it is worse than none. That last
      choice is the desktop session's, from its own measurement.
    - **Measured on the operator's PC, PROMPIT side only:** a signed copy of main, started with the launcher's own
      flags, answered its first request 0.58 to 0.78 s after the process started (four starts). Against that the hold
      was 4.2 s. NOT measured: WebView2's or WebKitGTK's own start, a cold start after boot, either VM, the app as
      installed.
    - **`splashFromMain` after this:** keep taking the icon from the shipped page (below) and the two tokens from
      main's `:root`; stop requiring `#splash` and `sp-` rules; keep the build stop for a missing mark or a token
      other than `--brand` and `--accent`. `scripts/prepare_test.ts` and `scripts/splash_probe.ts` pin the old
      shape (`#splash.on > svg.bm`, the `#opened` handoff timing) and change with it.
  - **The mark (PROMPIT side in place).**
    - **In the page:** one `<svg id="brandmark" class="bm" viewBox="0 0 64 64">` at the top of the rail, inside
      `<div class="rail-mark">`, 32 px. Its parts: `<path class="bm-b" d="M17 7H7V57H17M47 7H57V57H47"/>` (the two
      brackets, stroke 6, `--accent`), then `<g transform="translate(9 4.9) scale(1.05)">` holding the face exactly
      as it was (`.bm-face` > `.bm-brow`, `.bm-eyes` > `.bm-eyeL` + `.bm-eyeR`, `.bm-mouth`; classes `bm-f`, `bm-fs`).
      It still blinks (`@keyframes bm-blink`) and still follows the pointer. The letters (`bm-word`, `bm-i`, `bm-t`,
      the classes `bm-l` and `bm-g`) are gone from the page and the stylesheet.
    - **The favicon is the same drawing**, so the app's icon follows at the next build with no shell change (§4, Icon).
    - **`applyFrame` no longer touches the mark:** `frame=custom` only adds `html.tb`. There is no cropped view and no
      `data-full` on the mark.
    - **The header's lead box is empty** (§4, "The lead box is EMPTY since v12.54").
  - **The wordmark, for the start screen only ("wordmark too. Put the new brackets. Up to you") [SUPERSEDED 22 November
    2026: the start screen shows the mark alone, no letters; see "The start screen shows the mark alone" at the end of
    §8. Kept below as the record of what it was; do not build it].** The page shows no
    wordmark any more, so this is the one place it is drawn. The design is PROMPIT's session's pick: the icon, then
    the seven letters, all letters in `--brand` (the I and the T are no longer green: green is the face and its
    brackets). Its letters are the old wordmark's own paths, moved right by 65.55; the icon is the page's mark scaled
    to the cap height. A render of it on both themes goes to the operator with the v12.54 report (12 October 2026);
    they have not yet said yes or no to it, and may change it. The icon part must be taken from the shipped `index.html` at build time, as today, so it cannot differ from
    the app's; the letters are the shell's own static markup from here:

    ```html
    <svg class="wm" viewBox="0 11.5 486.45 55.2" role="img" aria-label="PROMPIT">
      <g transform="translate(-3.943 7.557) scale(0.9857)">
        <!-- the page's mark: brackets, then the face in its own group -->
        <path class="b" d="M17 7H7V57H17M47 7H57V57H47"/>
        <g transform="translate(9 4.9) scale(1.05)">
          <path class="fs" d="M9 13 h11"/>
          <rect class="f" x="9" y="18" width="10" height="10" rx="1.5"/>
          <circle class="f" cx="33" cy="22.5" r="4.8"/>
          <path class="fs" d="M11 36.5 q11 6 22 -5.5"/>
        </g>
      </g>
      <g transform="translate(65.55 0) scale(1.15)">
        <path class="l" d="M12 10 V58"/><path class="l" d="M12 14 h15 a13 13 0 0 1 0 26 h-15"/>
        <path class="l" d="M57 10 V58"/><path class="l" d="M57 14 h15 a13 13 0 0 1 0 26 h-15"/><path class="l" d="M64 40 L86 54.6"/>
        <circle class="l" cx="123" cy="34" r="20"/>
        <path class="l" d="M160 58 V14 L184 46 L208 14 V58"/>
        <path class="l" d="M225 10 V58"/><path class="l" d="M225 14 h15 a13 13 0 0 1 0 26 h-15"/>
        <path class="m" d="M270 14 H310"/><path class="m" d="M290 10 V58"/><path class="m" d="M270 54 H310"/>
        <path class="m" d="M326 14 H366"/><path class="m" d="M346 10 V58"/>
      </g>
    </svg>
    ```

    with `.l{fill:none;stroke:var(--brand);stroke-width:8;stroke-linecap:butt;stroke-linejoin:round}`,
    `.m{…the same with stroke-linejoin:miter}`, `.b{fill:none;stroke:var(--accent);stroke-width:6;stroke-linecap:butt;
    stroke-linejoin:miter}`, `.f{fill:var(--accent)}`, `.fs{fill:none;stroke:var(--accent);stroke-width:6;
    stroke-linecap:round;stroke-linejoin:round}`. `--brand` is `#f2f2fa` in Void and `#000004` in Neutral; `--accent`
    is `#1fe86a` and `#00362f`. Rendered in headless Chrome at 64, 28 and 16 px tall on both grounds; not rendered in
    WebView2 or WebKitGTK.
  - **The window buttons, instant:** specified in §4 ("The poll is still late, and the operator wants it instant").
    NOT built. The page changed nothing for it.
  - **A reply's image may go without approval (PROMPIT and the courier; nothing for the shell to build).**
    - **A second switch in each connector's Images field** (`images_auto` beside `images` in `prompit_state.json`
      under `connectors`, kept only as `true` and only while `images` is on; absent is off, and an update switches
      nothing on). On, a reply's image goes out exactly where that reply would go without approval anyway (the same
      people, the same daily count, never with a link); everything else still waits in OUTBOX with its picture.
      Turning it on pages the operator once (`approval-off`) and is in the record.
    - **How it is made safe:** the courier never opens a project's image and never trusts a hash a request brings.
      PROMPIT reads the picture under the folder's read rules, freezes its bytes in `<courier>/outbox-images/` as
      it does at an approval, and writes a TICKET in `<courier>/outbox-images/by-rule/` bound to the project, the
      request's file name and the request's exact bytes. The courier sends a pending request's image only with its
      own copy of both switches on and that ticket. No ticket, the request waits for a person; `approved/` still
      means a person decided.
    - **One more folder of the courier's own:** `outbox-images/by-rule/`. It lives with the courier's other folders
      and moves with them; nothing in it is a secret; PROMPIT clears a ticket an hour after its request has gone.
    - **The courier's code changed** (`images.ts`, `telegram.ts`, `discord.ts`, `email.ts`, `courier.ts`, the
      README), so each installed courier needs **"update code"** once after the merge, the desktop's own after its
      rebuild. An older courier beside a v12.54 PROMPIT is safe: it skips every pending request that names an image,
      and PROMPIT, seeing its `images.ts` has no ticket reader, tells the model the reply waits for approval and
      tells the operator to press update code.
    - **OUTBOX:** a held reply of a task that did not finish may now carry an image; its row says so, shows the
      picture (`GET /api/outbox/image?name=held/<task>/<file>`, the same route, behind the token), and is approved
      like any other, only for the bytes that were shown.
  - **The replace guard (the loop; nothing for the shell):** a `move replace` or `copy replace` onto a file the run
    itself placed by a move or copy, or an image it looked at with `view`, now goes through; before, a PNG could
    never satisfy "read it first". An unseen binary is refused in words that fit it. The delete guard is unchanged.
  - **What the shell ships:** the same 108 signed files; no new file, no new route, no new address on the courier's
    run line, no change to the page's policy.
  - **What the operator will see change:** the new icon (taskbar, window, installer, the browser tab) and the mark at
    the top of the rail, watching the pointer; an empty stretch where the header's mark was; no opening animation;
    a second box under Images in the Discord, Telegram and Email windows; "with an image" and **view image** on a
    held OUTBOX row.
  - **Not verified:** the desktop app with any of this; the Tauri icon tool's render of the new icon; the start
    screen or the instant buttons (neither is built); real Discord, Telegram or Gmail traffic with an image going by
    the rule; macOS.
  - **Merged (12 October 2026):** backup `<backup-folder>` (30 files with a hash list). Main
    verified OK first (108 files); after the copy, verify's BAD named exactly the 20 changed signed files, set-compared
    against a list computed from the old manifest; nothing new and nothing gone; re-signed with main's key: **108
    files**, OK, pin `d7b6-88d9...`, no key beside main. On main: check, lint (81 files) and the page check (3 PASS, 71
    notes) clean; the courier **212 / 0**; the suite **1,197 / 2** (15 ignored), both real-Chrome render tests. The
    five real-Chrome tests alone in main, three runs: 3, 4 and 4 of 5; the same five on a scratch copy of main as it
    was at v12.53, the same quarter of an hour: 4, 2 and 4 of 5. Failures under load, recorded as failures, at the
    same rate on the previous version's code; no render file changed. In the Linux VM the same day: 1,201 / 0, all
    five among the passes. Main's settings file is byte for byte what it was; the 18 + 2 test folders the suite made
    were removed, both listings equal to before.
  - **For the desktop, in order:** (1) `scripts/prepare.ts` stops asking for `#splash{` and the `sp-` keyframes, or
    the build stops; (2) the rebuild, which then carries v12.54 with the same 108 signed files; (3) "update code" in
    the rebuilt app for its own courier (and in main for main's): it copies the courier code of the PROMPIT it is
    pressed in. Until a courier on v12.53's code is updated, a reply with an image waits for approval there, whatever
    the second box says.
  - Not touched at the merge: either courier (both still running), the desktop folder, the Windows VM,
    `C:\path\to\prompit\dist`.
- **v12.55 (13 October 2026), MERGED to main the same day on the operator's "merge":** the operator's ten (one TASKS view, tighter Prop and DEPLOY panels, a larger port, the house label, clicks inside a house, City Hall's clerk, SUPPORT's explainers, a small SAVE, XHIGH). **Nothing here changes the contract between the shell and PROMPIT**: no new file, no new route, no change to the page's policy, the token, the title bar, the window buttons or the courier. What the desktop session needs to know:
  - **What the shell ships:** the same 108 signed files. Thirteen of them changed (`index.html`, `prompit.css`,
    `prompit_ui_butlerdesk.js`, `prompit_ui_city.js`, `prompit_ui_core.js`, `prompit_ui_profiles.js`,
    `prompit_ui_wire.js`, `prompit_promport.js`, `prompit_config.ts`, `prompit_engine.ts`, `prompit_request.ts`,
    `prompit_run.ts`, `prompit_state.ts`), so the desktop carries v12.55 only after its own rebuild from main, which
    is merged and re-signed (108 files, verify OK, the same key).
  - **The courier's code did NOT change**: no "update code" for this version. (A courier still waiting for v12.54's
    update code still needs that one.)
  - **`/api/llama/status` has one more field, `effortTop`** (`"high"` or `"xhigh"`): the name the loaded model's chat
    template gives its highest thinking level. The page reads it; the shell does not need to. It is `"high"` with no
    model loaded.
  - **`ui`/project settings:** a project's stored `butler_view` may now be `tasks`; a stored `active`, `now` or
    `queue` (the three views TASKS replaced) is read as `tasks` and never written again. A shell that reads
    `prompit_state.json` for anything of its own is unaffected: it is PROMPIT's file.
  - **The header, the rail and the title bar are untouched** (§4): no element moved in the header, `--h` is still
    30px, and the two panels were tightened by rules under `#panel-butler` and `#panel-deploy` only.
  - **Promport:** more is drawn on the south quay (three large ships, four gantry cranes, two more wharves, an oil
    jetty). Cost measured in a browser on this PC, the script time of one frame: whole map median 1.1 ms before and
    1.2 ms after, the port in view 0.6 ms and 0.7 ms; a headless Chrome with the port on screen kept 238 frames a
    second. Not measured in the desktop's own WebView2 or WebKitGTK window; if the city stutters there after the
    rebuild, that is where to look first (`portSprite` in `prompit_promport.js` keeps each ship and crane as one
    bitmap per zoom and light).
  - **What the operator will see change:** TASKS where three buttons were; shorter Prop and DEPLOY panels; a small SAVE
    beside Close in Review; a **?** on each of SUPPORT's four headings; in Promport the Prop's name over its house,
    CLICK TO VIEW on every computer, a DONE pile on the desk, a robot clerk in City Hall, and the larger port; XHIGH in
    the THINKING selector while Qwen3.8 27B (or any model whose template names that level) is loaded.
  - **Not verified:** the desktop app with any of this (it needs the rebuild); macOS.
  - **At the merge:** nothing in the desktop folder was touched, and neither courier (both still running). The gates'
    two suites ran on a byte-identical copy of main, so main's settings and records were not written (register
    §4.6eu, "Merged to main").
- **v12.56 (13 October 2026), MERGED to main the same day on the operator's "merge":** faster model loads on machines
  with less RAM than the model (the operator's "go on both"). Main is re-signed, 108 files, verify OK (register
  §4.6ev, "Merged to main"). **Nothing here changes the contract between the shell and PROMPIT**: no new
  file, no new route, no change to the page's policy, the token, the title bar, the window buttons or the courier.
  What the desktop session needs to know:
  - **What the shell ships:** the same 108 signed files. Five of them changed (`prompit_engine.ts`,
    `prompit_state.ts`, `prompit_config.ts`, `prompit_ui_engine.js`, `index.html`), so the desktop carries v12.56
    only after its own rebuild from main.
  - **The courier's code did NOT change**: no "update code" for this version.
  - **A stored load mode of "auto" may now start llama-server with `--load-mode dio`** (or `none` on a build that
    lists that value and not `dio`): only when the model and its vision file are larger than the machine's RAM, every
    layer goes to the card, the build's `--list-devices` names a card and its `--help` lists the value. Every other
    case passes what it passed before, and a mode the operator picked is never changed. At a start where the rule
    would choose, the server runs the build's `--list-devices` again and does not use the list it remembers (one
    more short-lived `llama-server` before the engine, as at the first start of a session). On Windows the RAM figure
    comes through the server's FFI (as since v12.16), so a server started without `--allow-ffi` never applies the
    rule. The settings stored in `prompit_state.json` do not change: `llama_opts.load` stays `"auto"`.
  - **On Windows the server reads the vision file while the engine starts**: the exact `--mmproj` path of its own
    launch line, whole, every 5 s, into one 1 MiB buffer that is thrown away, until the engine has loaded it. It is
    the server's own read (its `--allow-read`), inside one engine start, never a background service; it needs the
    RAM figure too, and a vision file no larger than an eighth of the RAM. Nothing for the shell to do. If the
    desktop ever scopes the server's `--allow-read`, the models folder has to stay readable, as it must already for
    the model list and the GGUF headers.
  - **`/api/llama/status`: an entry of `loads` may carry one more field, `picked`** (`"dio"` or `"none"`): what a
    stored auto was really started as. The page prints it in RECENT LOADS as `read auto (direct I/O)`. Absent on
    every other load. The shell does not need it.
  - **Two more `[prompit]` lines can appear in the engine's log** (the `LLAMA_LOG` stream the Shell tab shows): one
    at a start where the rule chose, one when the vision loop ends. No new event name.
  - **Measured on the Windows VM through PROMPIT itself (a scratch copy of each version, engine on its own port,
    the 27B Q4_K_M with its vision file, 32k, all layers on the card, load mode auto):** v12.55 ready after 129.7 s
    with available memory down to 265 MiB; v12.56 ready after 44 to 52 s over seven loads with 8.0 GB or more
    available, the engine's own command line carrying `--load-mode dio`, and the vision file loaded 0.9 to 1.0 s
    after the main model each time (24 s on v12.55). Two of those loads were a second start in the same session:
    there the build's `--list-devices` was seen to run again before the engine (0.4 s). The desktop app was closed
    during these runs and was not part of them.
  - **Not verified:** the desktop app with this (it needs the rebuild); the rule on Linux through PROMPIT (the
    engine alone was measured there; the Linux VM was off during the build and the merge); macOS.
- **v12.57 (14 October 2026), MERGED to main on 15 October on the operator's "merge, then run the night":** a quoted
  patch whose only fault is its indentation is applied instead of refused (the operator's "Go on all"), and B2 below.
  Main is re-signed, 108 files, verify OK (register §4.6ew, "Merged to main"). **Nothing here changes the contract between the
  shell and PROMPIT**: no new file, no new route, no change to the page's policy, the token, the title bar, the
  window buttons or the courier. What the desktop session needs to know:
  - **What the shell ships:** the same 108 signed files. Four of them changed (`prompit_actions.ts`,
    `prompit_loop.ts`, `prompit_config.ts`, and with B2 `prompit_engine.ts`), so the desktop carries v12.57 only
    after its rebuild. No update code: the courier did not change.
  - **One new kind in a run's record,** `patch-reindented` (and the `patch` line can end `, indentation
    corrected`). The record is PROMPIT's own file; the shell reads none of it.
  - **B2, the same version (the operator's "Finish the B2 fix for the next version", 14 October 2026):** the
    llama-server PROMPIT starts gets `--ctx-checkpoints 4` when its build lists the flag, and a "bad allocation"
    after the engine has answered in that load is restarted like any crash (same cap and back-off), with a Pump or
    Prop run waiting for the reload and repeating its step. This is PROMPIT's own child process: the shell starts
    PROMPIT, not llama-server, so nothing in the shell changes. A desktop install's `llama-crashes.log` and its
    alerts read as before, the alert line can end `; it ran out of memory after answering in this load`.
  - **§6 gained "A Steam Deck (SteamOS)"** the same day: the operator asked how to test there. Read from the code
    and the package, nothing run on a Deck.
  - **Measured on the Windows VM before the merge** (a scratch copy of WR signed with a throwaway key, the bench
    driving the real page, the 27B with its vision file, 32k): the engine's own command line carried
    `--ctx-checkpoints 4`; two Pump runs of 120 and 105 min, no engine loss and no restart, llama-server's private
    bytes at most 23.6 GB (v12.56 crashed at about 26.2 GB after 15 and 24 min). The desktop app was closed and not
    part of it.
  - **Not verified:** the desktop app with this (it needs the rebuild); Linux (the Linux VM is off); macOS; a real
    out-of-memory restart (memory never came near it in those runs).
- **v12.58 (15 October 2026), MERGED to main on 16 October on the operator's "merge":** two things, both on the operator's word. (1) A script that
  defines its tests with `Deno.test`, `Deno.bench` or `node:test`, which the sandbox runs as a plain script and so
  never runs those tests, is SAID to be one (the model, the record, the step list) and never counted as a pass: not
  adopted as the run's test, no verdict from PROMPIT's test run, not a pass at the finish line. Nothing about the
  sandbox changed. (2) THINKING has five steps: HIGH is a step of its own below XHIGH; on a model with nothing between
  medium and xhigh (Qwen3.8 27B) it is xhigh with its thinking held lower. A setting or profile saved before v12.58 as
  High (then the top step) is read as XHigh, once (the state file gains `effort_scale`). **Nothing here changes the
  contract between the shell and PROMPIT**: no new file, no new route, no change to the page's policy, the token, the
  title bar, the window buttons or the courier. What the desktop session needs to know:
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6ex, "Merged to
    main"). Thirteen changed (`index.html`, config, engine, loop, looptypes, protocol, request, rules, run, state,
    stream, the page's profiles and wire), so the desktop carries v12.58 only after its rebuild. No update code: the
    courier did not change.
  - **The state file** a desktop install keeps gains one field, `effort_scale: 5`, at its first save under v12.58.
    The shell reads none of it.
  - **The model's instructions** say the sandbox runs a script, never Deno.test (+3 characters). HIGH's limits were
    measured on the Windows VM and kept: 50% of XHIGH's thinking, at most 8,192 tokens.
  - **Measured before the merge:** two live courier-add runs on the Windows VM (a throwaway-signed copy), and on Linux
    the suite, the Linux-only breaks, the escape battery and the real llama.cpp through PROMPIT. The desktop app was
    closed on both VMs and not part of it.
  - **Not verified:** the desktop app with this (it needs the rebuild); macOS.
- **v12.59 (17 October 2026), MERGED to main the same day on the operator's "Merge":** two findings of the round 3 bench, on the
  operator's "go". (1) A whole-file write keeps the file's own last newline (a new file gets one); a `file:` block's
  content never had one, so every rewrite stripped it. (2) HANDOFF.md's LEARNED, and the earlier-cycle knowledge a
  cycle opens with, carry the same fact in other words once. Server side only: **nothing changes the contract between
  the shell and PROMPIT** (no file, route, policy, token, title bar, window button or courier change). Files changed:
  config (version), core, handoff, loop, looptypes, oneshot, run, the suite and the manual.
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6ey, "Merged to main").
    Seven changed (config, core, handoff, loop, looptypes, oneshot, run), so the desktop carries v12.59 only after its
    rebuild. No update code: the courier did not change.
  - **Not verified:** the desktop app with this; a run with a real model; Linux; macOS.
- **v12.60 (18 October 2026), MERGED to main on 19 October on the operator's "then merge":** three changes on the
  operator's "Go" (register §4.6ez; its A/B against v12.59: same pass rate, the mechanisms measured working). (1) The model's search
  walks the whole project, under the same per-file read guards. (2) The early handoff keeps room only for a file rewritten
  whole in this cycle. (3) A hung headless Chrome render is tried again: twice more for the self-test, once more for a
  run's page, never for a fenced page, each retry audited as `render-retry`. Server side only: **nothing changes the
  contract between the shell and PROMPIT** (no file, route, policy, token, title bar, window button or courier change).
  - **One thing a shell may notice:** a Pump run's render self-test can now take up to three render timeouts (60 s) when
    Chrome hangs, where it gave up after one (20 s). Renders that do not hang take the same time as before.
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6ez, "Merged to
    main"). Six changed (config, preview, looptools, looptypes, loop, run), so the desktop carries v12.60 only after its
    rebuild. No update code: the courier did not change.
  - **Not verified:** the desktop app with this; macOS.
- **v12.61 (19 October 2026), MERGED to main the same day on the operator's "merge":** DEPLOY's CONNECTORS group draws Discord, Telegram and Email as
  three icon buttons (the operator: "I want to see only the icon buttons and will show the popup as it is", then
  "Implement it as it's shown in the screenshot"). A press opens the connector's window, unchanged. The row's status line
  is the button's tooltip (`title`) and its `aria-label`; the rows' explainers sit on one ? at the group's heading. Page
  side only: **nothing changes the contract between the shell and PROMPIT** (no file, route, policy, token, title bar,
  window button or courier change).
  - **One thing a shell may notice:** the status line is now read by hovering, so it depends on the WebView showing a
    `title` tooltip, as Chrome does. Not measured in the desktop app on either system (WebView2, WebKitGTK).
  - **Files:** `prompit_ui_workspace.js`, `prompit.css`, `index.html` (one sentence in DEPLOY's ?), config (version),
    the suite, the manual. Discord's icon is the shipped `prompit_logo_discord.svg`; Telegram's and Email's are inline
    line drawings, so no new file is served or signed.
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6fa, "Merged to
    main"). Four changed (index.html, prompit.css, config, ui_workspace), so the desktop carries v12.61 only after its
    rebuild. No update code: the courier did not change.
  - **Not verified:** the desktop app with this (it needs the rebuild); macOS. Desktop 0.2.41 carries it and was
    installed on the Windows VM on 19 October 2026 (verify OK, 108 files); the tooltips there were not looked at.
- **v12.62 (19 October 2026), MERGED to main the same day on the operator's "merge if ready":** three page-side changes;
  one of them leans on the title bar's shape.
  - **Windows keep clear of the title bar (the operator's report: "Those clipped popups happen when the app is resized
    from its maximized size").** Measured in Chrome with `html.tb`: a tall window was centred in the whole page with
    32 px to spare, so from 1600 x 900 down its top sat at 32 px, inside the 52 px header row that is the title bar, and
    from 1366 x 768 down its re-check and close sat under `#tb-caps`, where the shell paints its window buttons. Now,
    under `html.tb` only, `.modal` has `padding-top:52px` and `.sheet` at most `100vh - 84px`: every window is laid out
    in the area below the header, 16 px from its top and bottom (measured at six sizes, 1920 x 1040 to 900 x 640:
    no window reaches the band). **The page assumes the shell's buttons stay within the header's 52 px**, as §4 has them
    (`#tb-caps` 144 px wide, the header's height). A shell that paints them taller would need the page told.
  - **Windows move by their title strip** (`movableSheets`, `prompit_ui_tail.js`): pointer events with pointer
    capture, the offset in the CSS `translate` property; a moved window stays 8 px inside the page and, under
    `html.tb`, 8 px below the 52 px band. Nothing in the shell changes. Measured in headless Chrome (real mouse
    events through CDP, 14 checks). **Not measured in WebView2 or WebKitGTK**: pointer capture and `translate` are
    standard in both current engines, but the desktop app was not run with this. The header's `app-region: drag`
    stays on the header only; a window's strip is not a drag region of the OS window.
  - **DEPLOY's PHONE ALERTS and EXTRA PROTECTION are buttons** like CONNECTORS (each opens the row's existing steps
    window); **Neutral's status dots** get their own green token, `--dot-ok`. No file, route, policy, token or
    courier change. Files: `prompit.css`, `prompit_ui_tail.js`, `prompit_ui_workspace.js`, `index.html`,
    `prompit_ui_check.ts`, `prompit_deploy.ts` (one error message's words), config, the suite, the manual.
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6fb, "Merged to
    main"). Seven changed (index.html, prompit.css, config, prompit_deploy.ts, prompit_ui_check.ts, ui_tail,
    ui_workspace), so the desktop carries v12.62 only after its rebuild. No update code: the courier did not change.
  - **Not verified:** the desktop app with this, on either system; macOS. Desktop 0.2.42 carries it and was installed
    on the Windows VM on 19 October 2026 (verify OK, 108 files, every v12.62 marker present); dragging a window and
    the title-bar clearance were not tried there.
- **v12.63 (20 October 2026), MERGED to main the same day on the operator's "Then merge afterwards":** page-side only
  (stylesheet and one page file); nothing in the shell changes.
  - **The header row's controls are one height (the operator's "Do 1"):** the engine chip 30 px (it was lifted to 32 in
    the header) and STOP ALL a 30 x 30 square (it was 28 tall), as tall as Preview. The header stays 52 px, its
    `app-region` rules, `#tb-caps` (144 px) and `html.tb` are unchanged, and measured in Chrome every header control
    still sits inside the row (chip and STOP ALL at top 11, Preview at 11). SEND and ADD TASK are 30 too (the message
    box stays 50 px in every mode); the panel toggles and the counts pill 24, the Prop switches 24.
  - **DEPLOY's buttons drawn as the app's own buttons** (no grey chips; two to a row), nothing kept under them (Gotify's
    web pages are in its window only: the panel's copy of the `window.open` to `http://localhost:<port>` button is
    gone, the window's stays, and the shell's `on_new_window` handling of it, noted above, is unchanged), and a bell
    drawn for Gotify's button. Gotify's logo file is still
    served and still shown, in its window, so the file list and its credit are unchanged.
  - **What the shell ships:** the same 108 signed files, verify OK under d7b6-88d9 (register §4.6fc, "Merged to
    main"); three changed (prompit.css, config, ui_workspace), so the desktop carries v12.63 only after its rebuild.
    No new file, route, policy, token or courier change; no update code.
  - **Not verified:** the desktop app with this, on either system; macOS. Desktop 0.2.43 carries it and was installed
    on the Windows VM on 20 October 2026 (verify OK, 108 files, every v12.63 marker present); the look was not checked
    there.
- **v12.64 (20 October 2026), MERGED to main the same day on the operator's "2merge" (read as "merge"):** the operator's "implement
  2, 3, 5, and 8 with a fix on the connectors' popups since I can only move them horizontally".
  - **Windows go down past the bottom edge, by their title strip.** Measured in Chrome with `html.tb` at 1600 x 860 and
    1366 x 728: the DISCORD, TELEGRAM and EMAIL windows opened with 8 to 40 px of room below them, so they had nowhere to
    go up or down. Now a moved window may go down until only its title strip (from the window's top to the strip's
    bottom, its 1 px border included) is left, 8 px above the page's bottom edge; up to 8 px below the 52 px band as
    before; across unchanged. A page made smaller pulls the strip back on. Measured with real mouse events through CDP,
    64 checks, desktop mode and plain browser, both sizes. **Not measured in WebView2 or WebKitGTK.** Nothing in the
    shell changes; the page still assumes the shell's buttons stay within the header's 52 px.
  - **New routes, all behind the token, Host and Origin like every `/api/*`:** `GET /api/report` and `POST /api/report`
    (`{at:"HH:MM"|""}`, the morning report's time), `GET /api/ready` (the last check, whether one runs, `held`),
    `POST /api/ready` (starts CHECK BEFORE LEAVING) and `POST /api/ready/stop`. Both GETs only read (GET-purity's list).
    A new socket event, `READY_CHECK`, carries the check's legs to the page. `prompit_state.json` gains `report`.
  - **The check's engine leg loads each engine profile the Props use** through the switch a task makes and then puts
    the engine back as it was (or stops it if it was stopped). The engine is PROMPIT's own child; the shell sees only
    PROMPIT's log lines. While the check runs, START_GEN answers ERROR then DONE (the page's run ends at once).
  - **The courier changed: update code is needed once after the merge.** `courier.status.json` gains a `gotify` object
    (`last_ok_at`, `last_ok_seq`, `last_fail_at`, `waiting`), which PROMPIT reads to follow the check's test alert; a
    courier older than v12.64 writes none, and the check then says "press update code". Two new alert kinds,
    `report` (integer figures in `report`) and `ready-test`; an older courier forwards both under its fallback words.
  - **What the shell ships:** still 108 signed files (no new module); eighteen changed: index.html, prompit.css,
    prompit_butlerdesk.ts, prompit_chats.ts, prompit_config.ts, prompit_core.ts, prompit_http.ts, prompit_oneshot.ts,
    prompit_rules.ts, prompit_run.ts, prompit_runs.ts, prompit_state.ts, ui_butlerdesk, ui_butlers, ui_init, ui_tail,
    ui_wire, courier/courier.ts. So the desktop carries v12.64 only after its rebuild.
  - **Not verified:** the desktop app with this, on either system; macOS; the Linux leg.
- **v12.65 (20 October 2026), MERGED to main on 21 October on the operator's "Fix and merge":** the operator's "there are still references to butler from the code ...
  fix/change that so it looks more organized. Without breaking anything". The code's own names now say Prop and Pep. No
  change to the launch line, the token handoff, the window or stopping (§3 to §5).
  - **Six files renamed, the signed set still 108 files:** `prompit_butlerdesk.ts` -> `prompit_propdesk.ts`,
    `prompit_butlerstate.ts` -> `prompit_propstate.ts`, `prompit_butlerstore.ts` -> `prompit_propstore.ts`,
    `prompit_oneshot.ts` -> `prompit_pep.ts`, `prompit_ui_butlers.js` -> `prompit_ui_props.js`,
    `prompit_ui_butlerdesk.js` -> `prompit_ui_propdesk.js`. This shell names none of them (checked: `scripts/`,
    `src-tauri/src`, `ui/`; its only "butler" is `prepare.ts`'s NEVER_SHIP entry `BUTLER_SECURITY_PLAN.md`, a document
    that kept its name). The shell copies the manifest's files, so a build from main picks the new names up by itself.
  - **An install updated over an older one keeps the six old files until the shell removes them.** Verify reads an explicit
    list (`integritySet`), so they are neither checked nor reported, and nothing imports or serves them. The shell has
    removed files the new manifest no longer names since 0.2.19 (v12.38's `prompit_shell.ts`), so nothing new is asked of
    it. **The merge moved the six old files out of main** into `archive/retired/` as `<name>.v12.64.<ext>` (as v12.38
    did), so a build from main does not carry them.
  - **Nothing the shell or an install sees by name changed:** routes (`/api/butler/*` included), socket events
    (`BUTLER_STATUS` included), the token, `prompit_state.json`'s keys and values (the mode ids `oneshot` / `butler`,
    `butler_view`, `butler_engine_idle`, `butler_user`), `.prompit_loop/<project>/butler.json`, the record and alert
    kinds (`butler-*`), the page's element ids (`panel-butler`, `butler-*`), the OS account `prompit-butler` and the
    `deploy/` scripts. A test holds that line (`rename v12.65`).
  - **On screen:** DEPLOY's "Butler user" button and window are "Prop user" (with its help texts); a Docs sentence and
    two console lines say Prop. Five sentences the model reads say "assistant" instead of "butler".
  - **The courier is unchanged: no update code.** `courier/` and `deploy/` are byte for byte v12.64's.
  - **What the shell ships:** still 108 signed files: 55 changed, the six above new, the six old gone. So the desktop
    carries v12.65 only after its rebuild.
  - **Linux, run 21 October 2026 (also v12.64's owed leg):** the suite 1,306 / 0 after one test fix (a v12.64 test
    asserted a Windows-only path refusal on every system); the Linux-only breaks, the escape battery, and the engine
    started by PROMPIT on both Linux profiles. Nothing the shell does was part of it.
  - **Desktop 0.2.45 carries it and was installed on the Windows VM on 21 October 2026**, over 0.2.44 (v12.64). The
    build carries main's manifest (2701c885, 108 files byte-equal to main in `build/prompit`; `shipped_files.txt` names
    the six new files and none of the old). Before: 18 marker rows False (the five v12.65 rows and the thirteen re-aimed
    at the new names), 183 True. After: verify OK at 108 files, deno 2.9.7, the courier task running on the app's deno,
    all 201 rows True, **the six old-named files gone from the installed folder** (the shell removed them, as it did
    v12.38's). `target/release` beside the build still holds the six old files from earlier builds; the installer is
    made from `build/prompit` (`tauri.conf.json` resources), which does not. The Linux VM was updated by the operator.
  - **Not verified:** the desktop app's window with this, on either system (nothing was looked at on screen); macOS.
- **v12.66 (21 October 2026), MERGED to main on 21 October on the operator's "merge":** the operator's "I thought MTP support is already built since it's a speed
  bump. Go ahead and build it". DECODING gains **MTP**: the engine PROMPIT starts gets `--spec-type draft-mtp` for a model
  with its own MTP layer, and that plus `--model-draft <head file>` for a model with an MTP head file the operator picks.
  - **The launch line can now carry `--spec-type draft-mtp` and a second model path** (`--model-draft`, a file in the models
    folder, never a path from the request; as the old "Draft model" choice already passed). Only when MTP is chosen, the
    header says the model or the head can, and the build's own `--help` lists `draft-mtp`. The engine is still PROMPIT's
    child; the shell sees only PROMPIT's log lines, now one more at the start ("MTP on: ..." or, as a NOTICE, why the load
    runs Plain). Nothing about the window, the token handoff or stopping (§3 to §5) changed.
  - **A start may take about 1 GB more of the card** with MTP on (measured on the Windows VM: Qwen3.8 27B +1,034 to
    +1,140 MiB; Gemma 4 26B the head file + 66 to 80 MiB). Plain is unchanged and still the default.
  - **Routes unchanged; two answers grow.** `GET /api/llama/models` adds `mtp_heads` (head files, by their headers),
    `mtp_build` (true, false, or null when not known) and per model `mtp_own`. `POST /api/llama/fit` adds `mtpMib` when
    MTP would run. `prompit_state.json`'s `last_fit` may carry `mtp: true`; RECENT LOADS and a run's ENGINE line say the
    decoding the launch line passed. The page now sends `draft: ""` for an empty pick (it sent null, which kept the last
    launch's file).
  - **The courier is unchanged: no update code.**
  - **What the shell ships:** still 108 signed files (no new module); nine changed: index.html, prompit.css,
    prompit_config.ts, prompit_engine.ts, prompit_gguf.ts, prompit_run.ts, prompit_state.ts, ui_engine, ui_init. So the
    desktop carries v12.66 only after its rebuild.
  - **Measured through PROMPIT's own engine start on the Windows VM** (WR's modules beside a copy of the desktop's state,
    port 8391, the desktop app itself untouched): Qwen's own layer and Gemma's head both drafting (llama.cpp's own
    "creating MTP draft context" / "loading draft model" lines, 279 of 356 and 281 of 353 drafts accepted), and Gemma with
    MTP set and no head running Plain with the notice. **Not verified:** the desktop app with this, on either system;
    Linux; macOS.
  - **A desktop build was started during the merge's gates** (the operator, before the merge was reported done; stopped
    by them afterwards). It ran after main was copied and re-signed, so it took the final code: main's `dist/` written
    then verifies OK at 49 files under d7b6, 46 byte-equal to main, the two launchers main's with only the packager's
    `.ts` -> `.js` rewrite, and the bundle. The only files main got after it are the contract's and the register's notes,
    and `dist/` carries neither. Whether that stopped build finished, and what the desktop folder holds, was not looked at.
  - **Desktop 0.2.46 carries it and was installed on the Windows VM on 21 October 2026**, over 0.2.45 (v12.65). The
    operator rebuilt after the merge was done: `build/prompit` holds main's manifest (4259fec5), its 108 signed files
    byte-equal to main; the installer (22:21, 32,716,525 bytes) hashed equal on both sides. Before: the eight v12.66
    marker rows False, 201 True (on the PC: 209 True on main, exactly those eight False on main with the merge backup's
    v12.65 files laid back). Installed by the one-off task in the operator's session (courier stopped, setup exit 0 in
    8 s, courier task Running again). After: verify OK at 108 files, deno 2.9.7, the courier on the app's deno, all 209
    rows True. **Not verified:** MTP run from the desktop app (no engine was started there), the window on screen, Linux.
- **v12.67 (22 October 2026), MERGED to main 22 October 2026 (re-signed, 108 files; no update code):** the operator's "implement the mtp optimization (item 1 and 2) and
  the kv cache, verify engine, crash fixes, if any". KV QUANT and CACHE REUSE act once switched on and saved; VERIFY ENGINE
  FEATURES is gone; MTP with vision keeps the image encoder on the CPU when both do not fit; a Windows spill is read and said.
  - **One route removed: `POST /api/llama/verify`.** Its button is gone from the page. Nothing in `C:\PROMPIT-apps` named
    it (searched 22 October 2026). It loaded the model itself, so a desktop that still called it would now get a 404.
  - **The status answer changes.** `engineVerified` is gone; `runningKvQuant` (what the running engine was launched
    with, null with none) and `saverFault` (the GPU fault that last switched a saver off) are added. `POST /api/llama/tune`
    answers `saver_fault` instead of `engine_verified`. `POST /api/llama/fit` may add `kvNote`, `visionCpu`,
    `withEncoderMib`, `measuredSharedMib`, `measuredSpilled`. `prompit_state.json` loses `engine_verified` at its next
    save and may carry `saver_fault`; `last_fit` and RECENT LOADS rows carry the cache, the encoder's place and the spill.
  - **The launch line can carry `--no-mmproj-offload`** (MTP on, vision on, llama.cpp's figures say tight or will not
    load, or the last load of the same settings spilled). Said in a NOTICE at the start. Never `-ctkd`/`-ctvd`.
  - **One more process on Windows, after each engine load:** the server runs `powershell -NoProfile -NonInteractive`
    once to read the engine's GPU Process Memory counters (by its pid; 8 s cap). The server already ran PowerShell for
    DEPLOY. Nothing on Linux.
  - **The courier is unchanged: no update code.** The window, the token handoff and stopping (§3 to §5) are unchanged.
  - **What the shell ships:** still 108 signed files (no new module); eight changed: index.html, prompit_config.ts,
    prompit_engine.ts, prompit_http.ts, prompit_run.ts, prompit_server.ts, prompit_state.ts, ui_engine; and the
    manual, which is not signed. So the desktop carries v12.67 only after its rebuild.
  - **Not verified:** the desktop app with this; Linux; macOS.
- **v12.68 (22 October 2026), MERGED to main 22 October 2026 (re-signed, 108 files; no update code):** the operator's
  "Go with 1 and 2" (2 = Deno 2.9.8 as its own version), then "Merge". The runtime only: no route, setting, record, page
  or courier change. Main's gates ran on 2.9.8 (the PC's own deno is 2.9.8 since this merge; 2.9.7 kept beside it).
  - **Ship `deno.exe` 2.9.8, Windows and Linux, from the next build.** 2.9.7 trusts emSign ECC Root CA - G3, the root behind
    eight eMudhra intermediate CA keys found trivially weak (reported 17 October 2026). 2.9.8 drops that root and rejects
    paths holding the eight keys ("fix(tls): distrust compromised eMudhra certificate authorities", denoland/deno#37046).
    Measured on the PC on 22 October: 2.9.7 accepted eMudhra's two G3 test sites (testevg3 and testovg3.emsign.com),
    2.9.8 refused both with `UnknownIssuer`, and discord.com was accepted by both.
  - **The file:** `https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-pc-windows-msvc.zip`, 42,917,472
    bytes, sha256 `cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf` (the release's `.sha256sum` and
    GitHub's digest agree). The `deno.exe` inside is signed by Deno Land Inc. and says `deno 2.9.8 (stable, release,
    x86_64-pc-windows-msvc)`, v8 15.0.245.2-rusty. For Linux take the matching archive from the same release and check it
    against its own `.sha256sum` (not checked here).
  - **Re-check the Linux bundle:** `deno bundle` comes with the runtime and is experimental (`CLAUDE.md` §4.1).
  - **The courier's code is unchanged: no update code.** But it runs on PROMPIT's own Deno (DEPLOY writes
    `Deno.execPath()` into its launcher), so a machine's courier is on 2.9.8 only once that binary is 2.9.8 AND the
    courier has restarted.
    - **Windows:** the app's `%LOCALAPPDATA%\PROMPIT\deno.exe`, which the installer replaces. The installs on the Windows
      VM pause and restart the courier task around it.
    - **Linux:** the courier runs on the shell's COPY `~/.local/share/PROMPIT/deno` (`courier.sh`:
      `DENO="/home/<user>/.local/share/PROMPIT/deno"`), not on `/usr/lib/PROMPIT/deno`. Observed on the Linux VM on 22
      October: the copy has the bundled binary's hash and was written at 13:12, after the 0.2.47 `.deb` at 12:45, so the
      shell refreshes it at the first start after an install. **For the shell:** keep doing that for 2.9.8. A running
      courier holds the old binary, so replace the copy by rename, never by overwriting it in place, and then restart
      the courier (DEPLOY's restart). Until both have happened, the Linux courier stays on 2.9.7.
    - The Windows VM's courier reaches discord.com, cdn.discordapp.com and api.telegram.org, and the Linux VM's reaches
      discord.com, so those two are what this is for. The PC's couriers reach only the local Gotify.
  - **`MIN_DENO` is 2.9.8:** a PROMPIT started on 2.9.7 now prints the start warning (never a refusal). A build that
    ships 2.9.8 never shows it.
  - **The Deno section of `THIRD_PARTY_NOTICES.md` moved to 2.9.8:** rusty_v8 150.4.0 is unchanged, so the 14 texts
    carry over; ten third-party crates changed, and two of them moved from MPL-2.0 to CDLA-Permissive-2.0. Still a
    DRAFT: the release blocker stays open.
  - **What the shell ships:** still 108 signed files; two changed, `prompit_config.ts` (the version) and
    `prompit_doctor.ts` (`MIN_DENO`); and the manual, which is not signed (one example line).
  - **Linux, measured with 2.9.8 on the Linux VM (22 October):** the suite 1,327 / 0 / 14 ignored, the courier 224 / 0,
    the escape battery all contained, and the real-Chrome renders 60 of 60 on both 2.9.8 and 2.9.7, with no hangs.
  - **Desktop 0.2.48 carries it and was installed on the Windows VM on 22 October 2026**, over 0.2.47 (v12.67).
    `build/prompit` holds main's manifest (c6ce4362), its 108 signed files byte-equal to main; `build/deno/deno.exe` is
    the verified 2.9.8 (sha256 `92439780…`, the PC's own); the installer (20:40, 32,779,826 bytes) hashed equal on both
    sides. Before: the three v12.68 marker rows False, the rest True (on the PC: 218 True on main, exactly those three
    False on main with the merge backup's v12.67 files laid back). Installed by the one-off task in the operator's
    session (courier stopped, setup exit 0 in 21 s, courier task Running again). After: verify OK at 108 files; the
    app's `deno.exe` says 2.9.8 and has the verified hash; the courier runs on it (so the Windows VM's courier is on
    2.9.8 from here); all 218 rows True. No engine started, no page opened.
  - **Not verified:** the installed Windows app's page and engine on 2.9.8 (only its files, its verify and the courier
    were checked); the Linux bundle (the operator built it on the Linux VM; it has not been checked here, nor whether
    the shell's copy `~/.local/share/PROMPIT/deno` is 2.9.8 and the courier restarted onto it); macOS.
- **v12.69 (23 October 2026), MERGED to main 24 October 2026 on the operator's "merge" (re-signed, 107 files; update code needed):** the operator's "Sounds good. Implement" on the app-wide audit's first group,
  security (`archive/restructure-tools/scope-audit-1023.md`, S1 to S10, S14, S15).
  - **The courier changed: update code is needed on every machine.** `courier/email.ts` (S10: an email instruction must
    be written To PROMPIT's address, new by its Message-ID, dated within 7 days, at most 100 a day), and both launchers:
    `courier.bat` and `courier.sh` now run `--no-prompt --allow-import=127.0.0.1:1 --allow-read=… --allow-write=…
    --allow-net=…` (S14). DEPLOY's update code copies them and writes the generated line, then restarts the courier
    (§3 to §5 unchanged). A launcher still carrying the line shipped before v12.69 reads as "shipped", not hand-edited,
    and Save & apply replaces it.
    - **For the shell:** anything that recognises the courier by its command line must not pin the old flag list: the new
      flag sits right after `--no-prompt`. PROMPIT's own recogniser (`courierProcesses`) matches the folder and
      `courier.ts`, so it is unaffected. Measured live on the PC: the real courier started by the real `courier.bat` ran
      with the flag, reached its one allowed host and kept polling; an import from jsr.io under the same flags was refused
      before any fetch (`rig-v1269-courier.ts`).
  - **One route gained a field:** `POST /api/outbox/decide` approves only with `request_sha256`, the `sha256` each
    OUTBOX row now carries (a waiting row and a held one); without it, or with another, 400 "the request is not the one
    shown here". A reject needs none; the hall and Telegram answer doors are unchanged. Nothing in the shell calls it.
  - **Auth:** every `prompit_auth` cookie a request carries is tried, so a cookie a preview page set for a longer path
    no longer locks the page out. The header and the address token decide as before. No shell change.
  - **Paths, for every caller including the editor:** on Windows an 8.3 short name segment (`GIT~1`, `NOTES~1.TXT`) is
    refused; a symlink or junction inside a project that leads into a place guarded by name (`.git`, `.github`…, the
    outbox's decided folders, the courier's, the trash, the skills, the rules file, credential names) is refused;
    `.env/`, `.env/.` and the like are judged as the file they open. A project whose `.prompit_run` is a link runs no
    script. No route changed.
  - **Redaction:** the launch token and the engine key are now registered with `redactSecrets`, so they are masked in
    every redacted output. The start banner still prints the token by design (not redacted).
  - **What the shell ships:** still 108 signed files (no new module); fifteen changed: `prompit_config.ts`,
    `prompit_paths.ts`, `prompit_rules.ts`, `prompit_skills.ts`, `prompit_auth.ts`, `prompit_engine.ts`,
    `prompit_sandbox.ts`, `prompit_outbox.ts`, `prompit_projects.ts`, `prompit_deploy.ts`, `prompit_deploylinux.ts`,
    `prompit_ui_workspace.js`, `courier/email.ts`, `courier/courier.bat`, `courier/courier.sh`; and the manual, which is
    not signed. So the desktop carries v12.69 only after its rebuild.
  - **Not verified:** Linux (the Linux VM was off: the file-link leg of the linked-skill test, a symlink in place of a
    junction, `courier.sh` under the new line and the escape battery are owed there); the desktop app with this; macOS.
  - **The rest of the audit, in the same version** (the operator: "Do the remaining ones. I'd rather them go in one
    merge"): bugs B1 to B35, UI U1 to U9 and contrast C1 to C3, performance P1 to P8, Windows MTP W2 to W4, and the
    connectors and waiting items S11, S12, S13, S16 to S28, the support wall for every model and STOP ALL's latch on the
    support cache. Still one version, v12.69.
    - **The courier changed again: update code, once, covers both.** `courier/courier.ts`, `email.ts`, `outbox.ts`,
      `telegram.ts`, `discord.ts`, the README and `courier.json.example`. S11 RETIRES the hand-written IMAP route:
      `courier/inbox.ts` is no longer shipped, signed, digested or copied, and nothing reads a route's `inbox`,
      `allow_from` or the `imap` account (said once a start, on the phone). **At the merge, main's `courier/inbox.ts`
      and `courier/inbox_test.ts` must be deleted** (a copy never removes a file; kept in `archive/retired/`; done at
      the merge on 24 October 2026: both MOVED, same bytes, into main's `archive/retired/`). A copy
      left in an INSTALLED courier folder is never loaded and is harmless. S17 (Telegram text cleaned), S19 (pairing
      guesses capped: 3 a person, 30 in all, then `pair_closed` in the courier's status), S20 (a legacy route's
      `auto_approve_to`: a link waits, 20 a day), S22 (Gmail's `Authentication-Results` read twice, both must agree),
      S18 (a Prop's hall post quoted after its first line), B35 (a huge email body no longer leaves a file `.claiming`).
    - **The signed set is 107 files** (was 108: `courier/inbox.ts` left it). No module added or removed on the server.
    - **One route added:** `POST /api/support/resume-auto` (token-gated like every `/api/*`), answering
      `{ ok: true, resumed: boolean }`. `GET /api/support` gains `auto_paused` (ms or null). `POST /api/stop-all`'s
      `stopped` list may carry "answers from the support cache, until you resume them in SUPPORT". The state file gains
      `support_auto_paused` (ms or null).
    - **One socket event added:** `RUNS_ACTIVE` (`{ loops: [project, …] }`), sent on every connect, so a reloaded page
      knows which Pump runs survived. A session that cannot save its settings also sends a `NOTICE` on connect. The
      shell need not handle either; a page it hosts does.
    - **DEPLOY:** `POST /api/deploy/courier-install` answers **409** with an error naming the file when, in a signed install, a
      courier source file no longer hashes to what was signed; nothing is copied. The engine fit estimate gains
      `fitCtx` and `kvFix` (the fit line's two presses, W3/W4) and a load record `smallBatch` (W2,
      `--ubatch-size 256` after a measured spill).
    - **Preview responses** gain `Permissions-Policy` (no camera, microphone, location, display capture, USB, serial,
      HID, Bluetooth, MIDI, payment, passkey, clipboard read, idle detection), `X-DNS-Prefetch-Control: off`, and
      `webrtc 'block'` in the CSP; the first answer from each preview port in a run carries
      `Clear-Site-Data: "cache", "cookies", "storage"`. A webview that hosts the Preview is affected the same way as a
      browser: a previewed page's storage lasts until PROMPIT restarts.
    - **Deploy scripts:** `setup-butler-user.ps1` gains `-Gotify` and the write denies (S12); `setup-butler-user.sh`
      installs `/usr/local/bin/prompit-run-as-butler`, root-owned, and DEPLOY's Linux text names that copy. Neither was
      run (elevation and a second account).
    - **Sandbox:** every scoped child (script, page checker, sealed tool) also runs `--no-npm` (S13); the self-test
      requires it. The Terminal strips `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `XAI_API_KEY` and `GOOGLE_API_KEY` too
      (S16), and the engine's children blank them.
    - **Not verified:** the desktop app with this build; Linux for the rest (the S27 install-parent leg, the Linux W3
      test, the Linux setup script, `courier.sh` under the courier changes); the W1 signed-out measurement; macOS.
  - **Merged to main, 24 October 2026** (register §4.6fj, "Merged to main"): main re-signed at **107 files** under
    d7b6-88d9, verify OK. The shell's `build/prompit` must hold main's new manifest and its 107 files, and no
    `courier/inbox.ts` left from an earlier copy (main no longer has one; what verify says about such a stray file was
    not measured). The desktop carries v12.69 only after its rebuild, and each courier needs update code once.
  - **Desktop 0.2.49 carries it and was installed on the Windows VM on 24 October 2026**, over 0.2.48 (v12.68). The
    build (01:54, after the merge's re-sign at 01:42): `build/prompit` holds main's manifest (96a9efc7) and its 107 signed
    files byte-equal to main, with no `courier/inbox.ts` (`target/release` still holds an old one from earlier builds; the
    installer takes `build/prompit`). The installer (32,821,745 bytes) hashed equal on both sides. Marker rows: 227, all
    True on main; on main with the merge backup laid over exactly 13 False (the 12 new v12.69 rows and the re-aimed
    DECODING row), and the same 13 False on the VM before. Installed by the one-off task in the operator's session
    (courier stopped, setup exit 0 in 10 s, courier task Running again). After: verify OK at **107** files, the app's
    `deno.exe` 2.9.8 (the verified hash), the courier running on it (report 3 s old), all 227 rows True, and
    `courier\inbox.ts` gone from the app folder (the installer removed it).
  - **Still the operator's on the VM:** update code for its courier (its folder still runs the v12.68 courier code), and
    the Prop account's setup run again for S12. **Not verified:** the installed app's page and engine (only its files,
    its verify and the courier were checked); the Linux bundle the operator built; macOS.
- **v12.70 (24 to 25 October 2026), MERGED to main 25 October 2026 on the operator's "merge" (re-signed, 108 files; update code needed):** the operator's "Plan
  for these, except streaming model's partial text out", then "Go": a Prop's messages show they were taken, a status line
  per task, faster pickup, and quick answers.
  - **The courier changed: update code is needed on every machine.** `courier/courier.ts`, `discord.ts`, `telegram.ts`
    and the README (its test line is now the gate's command). Its run line is unchanged: no new host, no new flag.
    - **A new folder in the courier's folder, `status-out/`**, written only by PROMPIT (one JSON per status line: a phase
      and numbers, no text) and read and removed only by the courier. Like `hall-out/`, the shell need not touch it.
    - **The pass timing changed.** While the bot reads a Discord channel into a Prop, a pass comes every 5 s instead of
      `poll_seconds`; and the wait between passes is a Telegram long poll while Telegram is on (an open HTTPS request to
      `api.telegram.org` for up to 10 s at a time, ended early by a message, which starts the next pass at once). No wait
      is longer than `poll_seconds`, so the status report (`courier.status.json`, written every pass) is never older than
      before; it can be much fresher. Mail and Email still run every `poll_seconds`. Anything in the shell that reads the
      report's age needs no change.
    - **The courier makes two new kinds of call**, to hosts it already has: Discord `PUT …/reactions/%F0%9F%91%80/@me`
      and `PATCH /channels/{c}/messages/{id}`; Telegram `setMessageReaction` and `editMessageText`. All behind the new
      per-connector switch, off until ticked.
    - **The courier's report (`courier.status.json`) gains fields, only while Show progress is on**: under `discord` and
      under `telegram`, `progress: true`, `status_today` (`posted`, `refused`), `status_last_refused` and
      `status_last_error` (plain words or null, no address); and why a receipt was refused, as `telegram.receipt_problem`
      (null when none) and in each Discord read channel's `read.receipt_problem` (absent when none). The page reads them
      through `GET /api/deploy/connectors` (`courier.status`), as before; a shell that only reads the report's age needs
      no change.
  - **One route added:** `POST /api/butler/quick` `{ project, on: boolean }` answers `{ ok: true, quick }` (400 when `on`
    is not a boolean, 404 with no Prop); token-gated like every `/api/*`. `GET /api/butler` and the `BUTLER_STATUS` event
    give each Prop `quick: boolean`. A Prop's `butler.json` gains `quick: true` (absent is off).
  - **Two fields in the state file**, through DEPLOY's existing routes: `connectors.discord.progress` and
    `connectors.telegram.progress`, `true` or absent. `POST /api/deploy/connectors` and `POST /api/deploy/telegram` accept
    `progress`; the connectors file DEPLOY writes for the courier carries it the same way.
  - **One alert kind added**, `quick-on` (the courier has words for it); switching Show progress on raises an
    `approval-off` alert, a kind the courier already knows.
  - **What the shell ships:** **108 signed files** (107 and the new server module `prompit_progress.ts`, in
    `INTEGRITY_SERVER_MODULES` and the packager's list). Changed beside it: `prompit_support.ts`, `prompit_run.ts`,
    `prompit_state.ts`, `prompit_deploy.ts`, `prompit_propstate.ts`, `prompit_propdesk.ts`, `prompit_http.ts`,
    `prompit_config.ts` (the version), `prompit_sign.ts`, `prompit_package.ts`, `index.html`, `prompit.css`,
    `prompit_ui_workspace.js`, `prompit_ui_propdesk.js`, and the three courier files above; and the manual and the
    courier's README. The desktop carries v12.70 only after its rebuild.
  - **Desktop 0.2.50 carries it and was installed on the Windows VM on 25 October 2026**, over 0.2.49 (v12.69). The
    build (19:00, after the merge's re-sign at 18:33): `build/prompit` holds main's manifest (53f8363e) and its 108
    signed files byte-equal to main. The installer (32,837,712 bytes) hashed equal on both sides. Marker rows: 232, all
    True on main and in `build/prompit`; on the VM before, exactly the 7 new v12.70 rows False. Installed by the one-off
    task in the operator's session (courier stopped, setup exit 0 in 10 s, courier task Running again). After: verify OK
    at **108** files, the app's `deno.exe` 2.9.8 (the PC's own hash, 92439780), the courier running on it (report 4 s
    old), all 232 rows True. Task, scripts and log deleted; the installer stays in Downloads.
  - **Still the operator's on the VM:** update code for its courier (its folder still runs the v12.69 courier code, so
    no receipts or status lines until then), and the Prop account's setup run again (v12.69's S12). **Not verified:** the
    installed app's page and engine (only its files, its verify and the courier were checked).
  - **Verified (25 October 2026):** the live run with stand-in Discord and Telegram on the PC and on the Linux VM (the
    real courier code, installed by DEPLOY, all six scenarios), and the Linux suite (register §4.6fk).
  - **Not verified yet:** the real Discord and Telegram on the Windows VM (the operator sends the messages), the desktop
    app with this build, a real model's quick answers, `status-out/` on the Prop account (as `hall-out/`, after the
    owed re-run of v12.69's Prop setup); macOS.
- **v12.71 (25 to 26 October 2026), MERGED to main 26 October 2026 on the operator's "merge" (re-signed, 108 files; no update code):** the operator's "plan it and include the memory archive one. Just make
  sure there's little to no bloat", then "Sounds good. Implement": a Prop's (and Pump's) memory no longer reads back
  PROMPIT's own notes or a connector message's ID as a fact, and what its budget cuts goes to `HANDOFF-ARCHIVE.md`
  (register §4.6fl).
  - **No route, field, socket event, alert kind or setting added.** The courier did not change: **no update code**.
  - **A new file PROMPIT may write into a project**, the memory file's way (`safeTarget`, in this process, an internal
    `FILE_WRITTEN` event per file written): `HANDOFF-ARCHIVE.md` beside `HANDOFF.md`, and for a paired Prop
    `collab/HANDOFF-<slug>-ARCHIVE.md`. At most 64 KB (oldest lines cut first); a file over 1 MB is left alone. A run can
    now emit two internal `FILE_WRITTEN` events for its memory where it emitted one; a shell that only shows or ignores
    them needs no change. The operator may delete the file at any time.
  - **What the shell ships:** still **108 signed files**. Changed: `prompit_handoff.ts`, `prompit_support.ts`,
    `prompit_run.ts`, `prompit_config.ts` (the version); and the manual. The page did not change. The desktop carries
    v12.71 only after its rebuild.
  - **Verified (26 October 2026), on the PC:** the suite and the courier's (gates), 33 new breaks seen to fail, the sweep
    of earlier breaks, the identity proofs, a replay on a real Prop's memory, and one live Prop task on a scratch copy
    with a scripted engine (the opening message and both files; no task woken in the 25 s after, but a Prop's watcher
    ignores events during its run and 15 s after, so the archive's `FILE_WRITTEN` itself is pinned at source only).
  - **Verified on Linux (26 October 2026, before the merge):** the suite on the Linux VM, **1,436 / 0 / 14**, and the
    courier's, **253 / 0** (register §4.6fl, "Linux leg").
  - **Merged to main, 26 October 2026** (register §4.6fl, "Merged to main"): main re-signed at **108 files** under
    d7b6-88d9, verify OK; verify's BAD before the re-sign named exactly the 4 changed signed files. The shell's
    `build/prompit` must hold main's new manifest and its 108 files. The desktop carries v12.71 only after its rebuild;
    no courier needs update code.
  - **Desktop 0.2.51 carries it and was installed on the Windows VM on 26 October 2026**, over 0.2.50 (v12.70). The build
    (03:52, after the merge's re-sign at 03:36): `build/prompit` holds main's manifest (b598d329) and its 108 signed files
    byte-equal to main; its `deno.exe` is 2.9.8 (92439780). The installer (32,825,742 bytes) hashed equal on both sides.
    Marker rows: 237, all True on main; on main with the merge backup laid over exactly the 6 new v12.71 rows False, and
    the same 6 False on the VM before. Installed by the one-off task in the operator's session (courier stopped, setup
    exit 0 in 10 s, courier task Running again). After: verify OK at **108** files, the app's `deno.exe` 2.9.8, the
    courier running on it (report 0 s old), all 237 rows True. Task, scripts and log deleted; the installer stays in
    Downloads. **Not verified there:** the installed app's page and engine (only its files, its verify and the courier
    were checked).
  - **Not verified:** a real model reading the archive line and searching the archive; the desktop app with this build
    beyond the checks above; macOS.
- **v12.72 (26 October 2026), MERGED to main 26 October 2026 on the operator's "merge" (re-signed, 109 files; update code needed):** the operator's "The sandbox is there for a reason. Implement it and make sure it
  can be used as a partner prop and that llama.cpp and stable diffusion can be set in the engine profile setup too for
  easier switching": images made with stable-diffusion.cpp's `sd-cli` (Qwen-Image 2.1), each written by the sandboxed
  worker (register §4.6fm).
  - **A second native program PROMPIT runs outside the sandbox, as it runs llama-server:** `sd-cli` (`sd-cli.exe` on
    Windows), the operator's own install. PROMPIT looks in `C:\sd.cpp` (and its `bin`, `build\bin`) and beside PROMPIT;
    on Linux `/usr/local/bin`, `~/sd.cpp`, `/opt/sd.cpp` and beside PROMPIT; or the full path set under SETTINGS, IMAGES
    (`sd_binary` in the state file). It is never run from inside a registered project. **The shell does not ship
    sd-cli** and needs no change for it; it runs under the engine's Job Object on Windows (`confineEngine`), so it dies
    with PROMPIT's process tree.
  - **A new folder beside the server:** `.prompit_images/`, one job's prompt and picture at a time, emptied as each image
    ends. It is operator data like the other `.prompit_*` stores: an update must not ship one, and the packager refuses
    to (`MUST_NEVER_SHIP`). It never holds anything between images.
  - **Routes added (behind the launch token, like every `/api`):** `POST /api/image/make`, `POST /api/image/stop`,
    `GET /api/image/status`, `POST /api/image/settings`, `GET /api/image/view?project=&path=` (a picture in a project,
    read through the OUTBOX picture reader, served `default-src 'none'`, `nosniff`, `no-store`).
  - **Socket events added:** `IMAGE_STATUS` (the image being made, by anyone, or null) and `IMAGE_DONE` (how the IMAGE
    window's own job ended). Neither carries a `tab_id`. START (`START_GEN`) is now refused with an `ERROR` and a `DONE`
    while an image job whose profile does not keep the chat engine loaded holds the card.
  - **Settings added to the state file:** `sd_binary` and `images_models` (the image profile models may use; absent = none,
    the default). Engine profiles may now be `{ kind: "image", name, image: {...} }` beside llama.cpp's.
  - **Alert kinds added:** `image-settings` (info: models may now make images) and `image-engine` (warn: the chat engine
    did not come back after an image). The courier has words for both, so **the couriers need "update code"** for them;
    an older courier sends them as a kind it does not know yet.
  - **The window:** a new IMAGE sheet (`#img-modal`) in the Discord window's design, opened from SETTINGS, IMAGES or an
    image profile's card. Nothing changes in the title bar, the header or the window buttons.
  - **What the shell ships:** **109 signed files**, 108 and the new server module `prompit_imagegen.ts` (in
    `INTEGRITY_SERVER_MODULES` and the packager's list). Changed beside it, the 27 signed files verify named at the
    merge: the server modules `prompit_actions`, `_api`, `_config`, `_engine`, `_hall`, `_http`, `_loop`, `_looptypes`,
    `_partner`, `_pep`, `_profiles`, `_projects`, `_propdesk`, `_run`, `_sandbox`, `_state`, the worker `prompit_writer.ts`,
    `prompit_sign.ts`, `prompit_package.ts`, `index.html`, `prompit.css`, the page scripts `prompit_ui_profiles`, `_props`,
    `_rail`, `_wire`, and `courier/courier.ts`, `courier/discord.ts`. Unsigned: the manual, `.gitignore`, CLAUDE.md, the
    test file. The desktop carries v12.72 only after its rebuild.
  - **Run on both VMs before the merge (register §4.6fm):** the real sd-cli beside PROMPIT's own llama-server, from the
    page, Pep, Pump and a Prop, and a paired image Prop. On Linux the sd-cli that ran is stable-diffusion.cpp's **Vulkan**
    build (its release has no Linux CUDA build), in `~/sd.cpp`, one of the places PROMPIT looks. **On Windows, Pump and
    Prop refuse an elevated server** (High integrity cannot start model scripts at Low integrity; said in those words
    since v12.24, `lowProbeRefusal`): a desktop build started elevated cannot run them, images included.
  - **Desktop 0.2.52 carries it and was installed on the Windows VM on 26 October 2026**, over 0.2.51 (v12.71). The build
    (14:55, after the merge's re-sign at 14:45): `build/prompit` holds main's manifest (9c74b4f9) and its 109 signed files
    byte-equal to main, `prompit_imagegen.ts` among them; its `deno.exe` is 2.9.8 (92439780). The installer (32,857,332
    bytes) hashed equal on both sides. Marker rows: 247, all True on main; on main with the merge backup laid over and the
    new module taken out, exactly the 11 new v12.72 rows False, and the same 11 False on the VM before. Installed by the
    one-off task in the operator's session (courier stopped, setup exit 0 in 9 s, courier task Running again). After:
    verify OK at **109** files, the app's `deno.exe` 2.9.8, the courier running on it (report 0 s old), all 247 rows
    True. Task, scripts and log deleted; the installer stays in Downloads. **The VM's courier still runs v12.71's code
    until update code is pressed there.** **Not verified there:** the installed app's page, engine and IMAGE window (only
    its files, its verify and the courier were checked).
  - **Not verified yet:** the desktop app's page and images; a real 8 GB card; macOS.
- **v12.73 (26 to 27 October 2026), MERGED to main 27 October 2026 on the operator's "merge" (typed "22merge"; re-signed, 109 files; update code needed):** the operator's "Can't we just
  add a text and image selector in Models in the engine settings ... So choosing one would then show the respective param
  settings for both?" and "Add the failed engine loads in recent. Proceed.": the image model is a TYPE in the engine
  settings, image partners and the IMAGE window are gone (register §4.6fn).
  - **Routes removed:** `POST /api/image/make`, `POST /api/image/stop`, `GET /api/image/view`. **Kept:** `GET
    /api/image/status` (now IMAGE's settings: the setup, why it makes nothing yet, the files each picker offers, sd-cli,
    the tick, the image being made) and `POST /api/image/settings` (now `{ setup }`, `{ on }`, `{ sd_binary }`; the old
    `images_models` field is ignored). Both behind the launch token.
  - **Socket events:** `IMAGE_DONE` is no longer sent. `IMAGE_STATUS` has the same payload (no `tab_id`); its `who` is
    never "the IMAGE window" or "Pep …" any more, since neither makes pictures.
  - **State file:** `images_models` is gone; added `image_setup` (the image model's settings), `images_off` (true only
    when the operator unticked "Pump and Prop may make pictures") and `image_aliases` (the names v12.72's image profiles
    had; each now means the built-in profile **Pictures**). The first start of a v12.72 state migrates it: its image
    profile becomes `image_setup` (unticked unless `images_models` named it), v12.72's `kind: "image"` entries are dropped
    from `engine_profiles` (every other entry is left exactly as stored), and the `_profiles` audit log says so, with an
    `image-tool` alert when Pump and Prop may then make pictures. Stored engine profiles hold llama.cpp profiles only.
  - **RECENT LOADS (`engine_loads`):** five kept (eight before); an entry may carry `failed` (a load that never answered,
    one per start, its reason redacted, at most 300 characters).
  - **Alert kinds:** one added, `image-tool` (info: Pump and Prop may now make pictures; raised when IMAGE becomes set up
    and ticked, and at the migrating start). v12.72's `image-settings` is no longer raised: the courier's words for it
    point to SETTINGS, IMAGES and MODELS USE, which v12.73 removed, so the new kind keeps an older courier from sending the
    operator there (it says the kind is newer than itself instead). The courier has words for `image-tool` and keeps
    `image-settings`'s for alerts already in the log, so **the couriers need "update code" for v12.73**
    (`courier/courier.ts` changed).
  - **The window:** the engine popover gains a TYPE row (`#eng-type`, TEXT / IMAGE) at its top and an IMAGE section
    (`#eng-image`); the IMAGE sheet (`#img-modal`), SETTINGS' IMAGES section and the profile editor's ENGINE kind are
    gone. Nothing changes in the title bar, the header or the window buttons. Neutral needs no new shell colour.
  - **Model replies:** a ```` ```<language>:<path> ```` block (```` ```html:index.html ````) is now written as a NEW file,
    through every check a `file:` block meets; one whose file is already there is held and the model told. No route,
    socket event or state field is added; Pump and Prop runs record it as the audit kind `labelled-file` (a held one as
    `write-refused`), and the chat draws it as a write marked "a new file only".
  - **What the shell ships:** still **109 signed files**, no module added or removed. Changed, the 26 signed files verify
    named at the merge: the server modules `prompit_actions`, `_api`, `_config`, `_engine`, `_gguf`, `_http`, `_imagegen`,
    `_loop`, `_looptypes`, `_partner`, `_profiles`, `_projects`, `_propdesk`, `_run`, `_state`, the entry
    `prompit_server.ts`, `index.html`, `prompit.css`, the page scripts `prompit_ui_chat`, `_core`, `_engine`, `_profiles`,
    `_props`, `_rail`, `_wire`, and `courier/courier.ts`. Unsigned: the manual, CLAUDE.md, the two test files. The desktop
    carries v12.73 only after its rebuild.
  - **Run on the Windows VM before the merge (register §4.6fn),** from WR's modules in a scratch folder through a one-off
    Medium-integrity task, the installed app untouched: the real files in `C:\Models` told apart by their own headers
    (Qwen-Image the image model, Qwen3-VL the text encoder, the VAE by its metadata; the text list without all three);
    START refusing the image model with no process started; a COPY of the installed v12.72 state migrated (its image
    profile "Image" became the setup, ticked, since v12.72 let models use it; deleted after); a Pump run and a text Prop
    task on Gemma 4 26B A4B in which the model asked for a picture (each made by the real sd-cli and written by the
    worker, the chat engine stopped and started again around it); and a Prop on Pictures making its task's picture with
    no model. **Not run there:** the page, the migrating start's record line and alert (the `image-tool` kind came after
    that run; the PC suite covers both), the courier, and the desktop app.
  - **Run on the Linux VM before the merge:** the headers (the same verdicts), a text Prop task and a Prop on Pictures
    (sd.cpp's Vulkan sd-cli, Qwen3.5 9B), and the labelled block with a real model in Pump and Pep (a new file written;
    asked again with the file there, held with the reason). The suite on the final stage **1,468 / 0 / 14**, the
    courier's **254 / 0**.
  - **Merged to main, 27 October 2026** (register §4.6fn): main re-signed at **109 files** under d7b6-88d9, verify OK;
    verify's BAD before the re-sign named exactly the 26 changed signed files. Gates: lint 82 files and check clean, the
    page checker PASS; the suite on a byte-identical gate copy 1,462 / 1 / 19 (the real-Chrome render test's
    "smallest-window shot", then 3/3 alone there and 3/3 in WR), run again **1,463 / 0 / 19**; the courier's 254 / 0.
    Main's settings, records, snapshots, install record (817 lines) and `dist/` unchanged. The shell's `build/prompit`
    must hold main's new manifest and its 109 files. **Every courier needs "update code"** (`image-tool`).
  - **Desktop 0.2.53 carries it and was installed on the Windows VM on 27 October 2026**, over 0.2.52 (v12.72). The build
    (03:04, after the merge's re-sign at 02:51): `build/prompit` holds main's manifest (3d9ece53) and its 109 signed files
    byte-equal to main; its `deno.exe` is 2.9.8 (92439780). The installer (32,875,179 bytes) hashed equal on both sides.
    Marker rows: 253, all True on main; v12.72's "IMAGE window and its routes" row taken out (v12.73 removed them; a
    v12.73 row asks that they are gone); on main with the merge backup laid over exactly the 9 new v12.73 rows False, and
    the same 9 False on the VM before. Installed by the one-off task in the operator's session (courier stopped, setup
    exit 0 in 8 s, courier task Running again). After: verify OK at **109** files, the app's `deno.exe` 2.9.8, the courier
    running on it (report 4 s old), all 253 rows True. Task, scripts and log deleted; the installer stays in Downloads.
    **The VM's courier still runs v12.72's code until update code is pressed there.** **Not verified there:** the
    installed app's page, engine and IMAGE settings (only its files, its verify and the courier were checked).
  - **Not verified yet:** the desktop app's page and images; a Telegram or Discord Prop asking for a picture; macOS.
- **v12.74 (27 October 2026), MERGED to main the same day** (the operator's "merge"; re-signed, 109 files, key d7b6;
  22 signed files changed, none added or removed): the operator's "Sounds good. Add C also. I like the /image
  command addition. No sd-server." after the Windows VM's image failures, the blank window, and pictures in the tree.
  - **For the shell: §4 gains "A page that is gone is loaded again"** (open, the shell's to build): reload on the page
    process failing, and after a restore when the page does not answer `window.prompitAlive()` or does not draw. The
    page side is in v12.74 (`window.prompitAlive`, and a two-frame repaint when the page comes back into view).
  - **Routes:** none added or removed. `GET /api/image/status` gains `fit` (with TEXT MODEL "stays loaded" and the
    text engine running: the model, the default size, the estimated and free card memory in MiB, whether a picture ran
    out of memory beside it, and whether it fits). `POST /api/workspace/file` answers a binary file with
    `{ binary, image, bytes, preview, preview_refused? }` instead of its bytes as text; `PUT` refuses to write over one.
  - **Socket events:** `LLAMA_STATUS` gains `parked` (the text engine was unloaded for a picture by a Prop on Pictures
    and loads again with the next text task). No event added.
  - **State file:** a Prop's queued task may have `src: "image"` with `reply: { via, to, id }` (an /image task).
  - **Alert kinds:** one added, `image-failed` (warn: the same picture failure twice in one run or Prop task, so no
    more pictures in it). The courier has words for it: **the couriers need "update code" for v12.74**.
  - **What the shell ships:** still 109 signed files, no module added or removed. The changed files are listed at the
    merge.
  - **Checked in WR:** suite 1481 passed / 0 failed, courier 255 / 0, 119 breaks seen to fail, the sweep of the older
    breaks with none lost, both identity proofs. Live on the Windows VM from a scratch folder (not the installed app):
    a picture beside a text model that did not fit (the model unloaded and back), and `/image` from a scratch Telegram
    courier folder (the picture made, the answer waiting for approval, the text model parked and woken).
  - **Not verified:** the shell's reload (not built); the installed desktop app with this build; Linux; macOS.
  - **For the desktop build:** `build/prompit` must hold main's new manifest and its 109 files. **Every courier needs
    "update code"** (`image-failed`); the VM's courier runs the code of the PROMPIT it was last updated from.
  - **Desktop 0.2.54 carries it and was installed on the Windows VM on 27 October 2026**, over 0.2.53 (v12.73). The build
    (10:30, after the merge's re-sign at 09:11): `build/prompit` holds main's manifest (addbb6af) and its 109 signed files
    byte-equal to main; its `deno.exe` is 2.9.8 (92439780). The installer (32,893,268 bytes) hashed equal on both sides.
    Marker rows: 264, all True on main; on main with the merge backup laid over exactly the 11 new v12.74 rows False, and
    the same 11 False on the VM before. Installed by the one-off task in the operator's session (courier stopped, setup
    exit 0 in 10 s, courier task Running again). After: verify OK at **109** files, the app's `deno.exe` 2.9.8, the courier
    running on it (report 3 s old), all 264 rows True. Task, scripts and log deleted; the installer stays in Downloads.
    **The VM's courier still runs v12.73's code until update code is pressed there.** **Not verified there:** the
    installed app's page, engine, pictures and `/image` (only its files, its verify and the courier were checked).
- **v12.75 (27 to 28 October 2026), MERGED to main 28 October 2026** (the operator's "merge"; re-signed, 109 files, key
  d7b6; 76 signed files changed, none added or removed; update code needed): the operator's eight items before the private GitHub repo
  (the Prop buttons' order and names, three settings into SETUP, the roster dragged into order, a profile's own load
  mode, RESET for each connector, the credits, the picture's speed on the engine chip) and the whole-app review's fixes.
  - **For the shell:** nothing in §4 changes. The Prop panel's buttons read SETUP, ROSTER, FILES, TASKS, LOGS,
    TRANSCRIPTS, SUPPORT; the view names stored and sent stay (`setup`, `roster`, `folders`, `tasks`, `done`, `chat`,
    `support`).
  - **Routes:** one added, `POST /api/deploy/connectors/reset` with `{ connector: "discord" | "telegram" | "email" }`,
    answering `{ ok, connector, moved, left, dest, installed, asked, restart_needed, launcher, courier_current?,
    line_refused? }`; 400 for any other word; 409 while a Prop has a task from that connector queued or running.
    `GET /api/deploy/connectors` gains `courier.resets_waiting` (the connectors whose reset the courier has not taken).
    `POST /api/chat/sessions/new` answers 500 and clears nothing when the live chat could not be archived;
    `POST /api/chat/sessions/open` answers 500 when the chat could not be opened (its saved copy stays) and 404 only
    when it is gone.
  - **Socket events:** on connect the server sends `IMAGE_STATUS` right after `LLAMA_STATUS`. `IMAGE_STATUS` gains
    `s_per_step` (sd-cli's seconds a step, or null). `LLAMA_LOG` may carry `src: "image"`, one line per drawing step.
    A frame that parses to anything but a JSON object is answered with one `ERROR` and nothing else (a `null` frame
    used to end the server). No event added.
  - **State file:** `ui.prop_order` (the roster's order, project names, at most 200); `profile_load: 1`, the stamp that
    a file's engine profiles were set to load mode auto once (a file without it has every profile set to auto at its
    first read); a profile's `engine.load` is its own, auto when absent.
  - **Preview responses:** the first answer from each preview port carries `Clear-Site-Data: "cache", "storage"`, no
    longer `"cookies"`: a cookie is kept by host, not port, so clearing cookies from a preview port also deleted the
    page's own sign-in cookie on 127.0.0.1 (the page showed LOCKED at its next reload). A webview hosting the Preview
    gets the same header.
  - **The courier (every courier needs "update code" for v12.75):** it takes a `connector-reset-<connector>.json` that
    PROMPIT leaves in its folder (the connector's name and the time, nothing else), forgets what it kept for that
    connector, puts that connector's secrets in `courier.json` back to their PASTE- text, then removes the file;
    `courier.status.json` gains `resets`. Its state gains Telegram's `bot` (the bot's public ID, the digits before the
    colon in its token) and Email's `account`, so another bot or account is noticed by itself. A damaged alert line no
    longer stops it.
  - **What the shell ships:** no file added or removed. The changed files are listed at the merge.
  - **Not verified yet:** the desktop app with this build; macOS. Linux: measured with the second round, below.
  - **The review's second round (28 October 2026), the operator's "do the found not fixed":**
    - **`prompit.bat`'s deno line now ends `prompit_server.ts %PROMPIT_NOOPEN%`.** The variable is empty unless the
      launcher itself was started with `--no-open` (the watchdog's restart), and only that one word is ever passed on.
      A shell that copies the launcher's flags at build time takes everything up to `prompit_server.ts` and adds its
      own `--port <P> --no-open`, as §3 says: it must not copy `%PROMPIT_NOOPEN%`, which is not a flag. The launcher
      also no longer pauses at its end when started with `--no-open`, and names its folder through a FOR variable, so
      a path holding ")" (`C:\Program Files (x86)\...`) no longer aborts it.
    - **Closing the window or reloading the page with unsaved editor edits now asks first** (the page's `beforeunload`).
      In a browser that is the browser's own "Leave site?" question. **Not verified in the desktop shell** (Tauri:
      WebView2 on Windows, WebKitGTK on Linux): check on the VM that the window's close button and F5 with a dirty
      editor either ask or are handled by the shell, and that a clean page closes without a question.
    - **Routes:** `POST /api/projects/close` and `POST /api/projects/remove` answer 409 while a run or a Prop task is
      working in the folder, and stop nothing first. `POST /api/projects` (add) and `POST /api/projects/open` answer 400
      for a folder inside a registered project or one holding one (a folder registered before this rule is not opened,
      and is not forgotten or changed). A Prop desk endpoint whose change could not be saved answers 500 ("that could
      not be saved, so it was not done: ..."). `POST /api/deploy/dirs` answers 400 for a courier folder that is a whole
      drive or holds PROMPIT's own folder.
    - **Socket events:** none added. Terminal output (`TERM_DATA`) is no longer sent to a page more than 8 MiB behind
      on reading; once it has read down to 4 MiB it is sent `TERM_LIST` (every terminal's recent screen), as a
      reconnect is. A webview that stops reading its socket no longer grows the server without bound (measured: a page
      that read nothing was sent 200 MiB, and the server held 204 MiB more).
    - **The courier (update code):** Telegram's receipt waits the time Telegram names after a rate limit; an email is
      never filed under a number a file in `email-in/` or `support-in/` already carries; the run line in `courier.bat`
      and `courier.sh` carries `--no-npm`.
    - **What the shell ships:** no file added or removed.
    - **Measured on Linux (the Linux VM, 28 October 2026, both rounds):** the suite and the Linux breaks; `courier.sh`'s
      `--no-npm` (an npm import refused, no request made; the control without it made one); and Void's `color-mix`
      tints in WebKitGTK, the shell's engine there (libwebkit2gtk-4.1 2.52.6). They resolve as in Chromium:
      `.btn.danger`'s border `#f4646d` at 0.30, STOP ALL's at 0.45. The shell needs nothing for them. That was in an
      offscreen WebKitGTK view under Xvfb, not in the shell's own window.
    - **Not verified yet:** the desktop app with this build (on either system, `beforeunload` included); macOS.
  - **Merged to main, 28 October 2026** (register, "Merged to main" after the v12.75 addendum): main re-signed at
    **109 files** under d7b6-88d9, verify OK. The 76 signed files that changed: 8 in `courier/`, the two `deploy/`
    scripts, `index.html`, `prompit.bat`, `prompit.css`, PROMPORT, 15 page scripts, and 47 server, build and checker
    modules. None added or removed.
  - **For the desktop build:** `build/prompit` must hold main's new manifest and its 109 files, the new `prompit.bat`
    among them (its deno line ends `%PROMPIT_NOOPEN%`; a shell copying the flags stops at `prompit_server.ts`, as
    above). **Every courier needs "update code"** for v12.75 (RESET, the receipt's wait, the email numbering,
    `--no-npm`). A courier runs the code of the PROMPIT it was last updated from.
  - **Desktop 0.2.55 carries it and was installed on the Windows VM on 28 October 2026**, over 0.2.54 (v12.74):
    - **The build** (20:05, after the merge's re-sign at 19:45): `build/prompit` holds main's manifest (b9f268d8) and
      its 109 signed files byte-equal to main; its `deno.exe` is 2.9.8 (92439780). The installer (32,925,890 bytes)
      hashed equal on both sides.
    - **Marker rows:** 273, all True on main. On main with the merge backup laid over, exactly the 11 new v12.75 rows
      read False, and the same 11 were False on the VM before.
    - **The install:** by the one-off task in the operator's session: courier stopped, setup exit 0 in 9 s, courier
      task Running again.
    - **After:** verify OK at **109** files, the app's `deno.exe` 2.9.8, the courier running on it (report 5 s old), all
      273 rows True. Task, scripts and log deleted; the installer stays in Downloads.
    - **The VM's courier still runs v12.74's code until update code is pressed there.**
    - **Not verified there:** the installed app's page, `beforeunload` included (only its files, its verify and the
      courier were checked).
- **v12.76 (28 October 2026), MERGED to main 28 October 2026** (the operator's "merge"; re-signed, 109 files, key d7b6;
  4 signed files changed, none added or removed; update code needed; PROMPIT_REQUESTS.md item 42, the desktop session's
  finding): Telegram messages dropped as "filed already" after a RESET, and replies routed to the wrong Prop after one.
  - **The cause:** after a reset or a new bot, Telegram's numbering starts again. PROMPIT's check for a message it had
    already filed matched the chat and message number alone (`tg_ref`), and RESET keeps `inbox/telegram/settled/`, so a
    new "hey" with the same chat and number as an old settled message was taken as that message and its file deleted,
    unfiled, without a word. The courier's own check of `telegram-in/` was the same.
  - **The fix:** both sides tell one message by the chat and number, the sender and the send time Telegram gives it
    (`tg_ref`, `author_id`, `at`; `sameTelegramMessage` in `prompit_telegram.ts` and `courier/telegram.ts`, a test holds
    them equal). The same message handed over twice still has the same send time, so it is still filed once.
  - **For the shell:** nothing in §4 changes. No route, no socket event, no state field.
  - **Alerts:** one kind added, `telegram-duplicate` (severity info): a Telegram message taken as one already filed, naming
    the file. The courier words it on the phone ("Telegram message not filed again"), so the courier needs "update code".
  - **The courier (update code):** the `telegram-in/` check above and the alert's words; and (round two, the
    operator's "Fix what needs fixing") every Telegram receipt it writes (`outbox/sent|failed/*.json` in a Prop's folder,
    and `telegram-out/sent|failed/`) gains `courier.epoch`, its numbering's id, when its state has one.
  - **Replies after a reset (round two):** a message with no address that replies to an earlier one goes to the Prop
    holding that message or post IN THE COURIER'S CURRENT NUMBERING only (`telegramReplyMember`); before, an old message
    with the same chat and number in another Prop's folder took it. A reply to a post whose receipt has no
    `courier.epoch` (an older courier's) goes to the Prop last written to, or the default.
  - **What the shell ships:** no file added or removed. Changed: `prompit_telegram.ts`, `prompit_config.ts` (the version),
    `courier/telegram.ts`, `courier/courier.ts` (both rounds: the same four).
  - **Messages already dropped** (the operator's "hey" and image prompt on Linux) are not brought back: send them again.
  - **Measured on Linux (the Linux VM, 28 October 2026):** the suite 1,663 / 0 / 15, the courier 274 / 0, v12.76's 11
    main-suite breaks all seen to fail there.
  - **Not verified yet:** a real bot with this build, the desktop app with it, macOS.
  - **Merged to main, 28 October 2026** (register, "Merged to main" after §4.6fq): main re-signed at **109 files** under
    d7b6-88d9, verify OK. The 4 signed files that changed: `prompit_telegram.ts`, `prompit_config.ts`,
    `courier/telegram.ts`, `courier/courier.ts`. None added or removed.
  - **For the desktop build:** `build/prompit` must hold main's new manifest and its 109 files. **Every courier needs
    "update code"** for v12.76 (the same-message rule, the receipt's `epoch`, the alert's words). A courier runs the code
    of the PROMPIT it was last updated from.
  - **Desktop 0.2.56 carries it and was installed on the Windows VM on 28 October 2026**, over 0.2.55 (v12.75):
    - **The build:** `build/prompit` holds main's manifest (620127f92a1f7195) and its 109 signed files; its `deno.exe` is
      2.9.8 (92439780). The installer is 32,935,554 bytes.
    - **Marker rows:** 277, all True on main. On a v12.75 copy, exactly the 5 new v12.76 rows read False, and the same 5
      were False on the VM before.
    - **The install:** by the one-off task in the operator's session: courier stopped, setup run silently, courier task
      Running again.
    - **After:** verify OK at **109** files under d7b6-88d9, `PROMPIT_VERSION` v12.76, the app's `deno.exe` 2.9.8, the
      courier and Gotify tasks Running, the courier on the app's deno (report 2 s old), all 277 rows True. Task and
      scripts deleted; the installer stays in Downloads.
    - **The VM's courier still runs its old code until update code is pressed there.**
    - **Not verified there:** the installed app's page, and a real bot (only its files, its verify and the courier were
      checked).
- **The repository (29 October 2026; not a version, no signed or shipped file changed):** `C:\path\to\prompit` is to become
  a git working tree (GitHub Desktop), so a `.git/` folder will sit in it. The desktop build takes main's files by the
  manifest's list and never reads it.
  - **Two files, identical in WR and main, neither signed:** `.gitattributes` (new, `* -text`) and `.gitignore` (the
    courier's own files added: `courier/courier.json`, its state, status and `connectors.json`, `courier/*-in/`,
    `courier/*-out/`, `courier/outbox-images/`).
  - **Why `.gitattributes`:** GitHub Desktop 3.6.7's own git sets `core.autocrlf=true`. Measured: a clone made with it
    changed 108 of the 109 signed files (LF written back as CRLF) and `verify` failed; with `* -text` the clone is
    byte-identical to main (138 of 138) and `verify` is OK. Desktop writes its own `* text=auto` only when the folder has
    no `.gitattributes`.
  - **For the shell:** build only from `C:\path\to\prompit` or a clone of this repository, and run `verify` first. A clone
    has no `prompit_state.json`, `CLAUDE.md` or `archive/`. A signed folder with any file changed refuses to start, so
    unsigned commits pulled into main stop it until it is re-signed.
- **AUD, the audio model (29 October 2026; on branch `claude/project-thread-o4w8xa`, not merged, not signed):** speech to
  text with LFM3-Audio-2B or another llama.cpp audio model, as a second llama-server PROMPIT starts only while it
  transcribes. See the manual's "Audio (speech to text)".
  - **The launch line changes:** `--allow-net` gains `127.0.0.1:8081`, in `prompit.bat` and `prompit.sh` alike (§3 and the
    Linux contract above). Copy it from `prompit.bat` as ever. `--port` now also refuses a value that puts the app or its
    previews on 8081.
  - **Two new server modules in the signed set:** `prompit_secondary.ts` and `prompit_audio.ts`, listed in
    `INTEGRITY_SERVER_MODULES`. The manifest is not re-signed on the branch; `build/prompit` needs main's new manifest
    once this is merged and signed.
  - **One courier line:** `courier/courier.ts` gains the phone's words for the new alert `audio-tool` (Pump and Prop may
    transcribe). A courier needs "update code" to word it; until then it arrives as a kind the courier does not know yet.
  - **The microphone.** The app page now sends `Permissions-Policy: microphone=(self)` and the composer asks for the
    microphone with `getUserMedia` (Web Audio, no worklet file) only when the operator presses its button.
    - **Windows (WebView2):** when the host does not handle `PermissionRequested`, WebView2 shows its own prompt (Wails'
      permissions page, read 29 October 2026). Not tried in the desktop app.
    - **Linux (WebKitGTK):** without a `permission-request` handler WebKitGTK denies the request (same page; WebKitGTK's
      own reference says only that the request is completed by its class). The microphone then reports "could not be
      opened" and nothing else breaks. Allowing it needs a handler in the shell that allows a user-media request for audio
      from the app's own origin only. That is a shell change for the operator to approve; nothing here asks for it.
  - **Not verified:** with the real model, on Windows, or inside the desktop app. The tests run a stand-in llama-server on
    Linux.
- **AUD follow-ups (29 October 2026; on branch `claude/project-thread-o4w8xa`, not merged, not signed):** the audio model
  stays loaded for AUD's KEEP LOADED minutes (10 by default), the microphone's words land at each pause while the
  operator speaks, LANGUAGE is a list (English by default), replies can be read aloud, and MIC KEY (Alt+S) starts and
  stops the microphone. See the manual's "Audio (speech to text)".
  - **No new module, port, launch flag or dependency.** One new route, `POST /api/audio/speak` (JSON `{text}` in, a WAV
    out), behind the launch token like every `/api` route.
  - **Sound out:** the page plays a reply with Web Audio (`AudioContext`, `decodeAudioData`). A shell that blocks
    audio output, or autoplay without a gesture, would leave "Read replies aloud" silent; the speaker button is a
    gesture. Before the page has had a click or key (`navigator.userActivation.hasBeenActive`), a reply is not read by
    itself. Not tried in the desktop app.
  - **No regex lookbehind in the page's scripts** (a test keeps it out): WebKitGTK before 2.40 cannot parse one, and the
    whole script file would fail to load.
  - **The key:** a `keydown` listener on the page (Alt+S by default). A shell that takes Alt+S for itself would keep it
    from the page.
  - **Hold to talk (29 October 2026):** the microphone button and MIC KEY record while held (pointer events with pointer
    capture; `keyup` and the window's `blur` end the hold). A shell that swallows `keyup` or `pointerup` would leave a
    recording running until the 5-minute stop or the window losing the focus. Not tried in the desktop app.
- **EMB, the embedding model (29 October 2026; on branch `claude/project-thread-5ns9jf`, not merged, not signed):** search
  by meaning and a run's recall with EmbeddingGemma 2 or another llama.cpp embedding model, as a second llama-server
  PROMPIT starts only while it indexes or searches. See the manual's "Search by meaning (embeddings)".
  - **The launch line changes:** `--allow-net` gains `127.0.0.1:8083`, in `prompit.bat` and `prompit.sh` alike (§3 and the
    Linux contract above). Copy it from `prompit.bat` as ever. `--port` now also refuses a value that puts the app or its
    previews on 8083, so the first block clear of 8080, 8081 and 8083 is 8084 and up (8000 still works).
  - **One new server module in the signed set:** `prompit_embed.ts`, listed in `INTEGRITY_SERVER_MODULES`. The manifest is
    not re-signed on the branch; `build/prompit` needs main's new manifest once this is merged and signed.
  - **Two courier lines:** `courier/courier.ts` gains the phone's words for the new alerts `embed-tool` (Pump and Prop may
    search by meaning) and `embed-folder` (a folder outside the projects was added). A courier needs "update code" to word
    them.
  - **A new folder PROMPIT writes:** `.prompit_embed/` in the install folder, for the indexes. Already covered by the
    `.prompit_*/` line in `.gitignore`; the shell must leave it writable as it does `.prompit_loop/`.
  - **Not verified:** with the real model, on Windows, or inside the desktop app. The tests run a stand-in embedding server
    on Linux. (Run with the real model on 30 October 2026, it indexed nothing; fixed in v12.79, below.)
- **llama.cpp's outside settings closed (29 October 2026; on branch `claude/project-thread-3pfcwt`, not merged, not
  signed):** every llama-server PROMPIT starts (the text engine, AUD, DCN and EMB) ignores the user's llama.cpp
  `config.ini` and the `LLAMA_ARG_*` settings that could open it up. See the manual's "llama.cpp's own settings stay out".
  - **A new folder PROMPIT writes:** `.prompit_engine_config/` in the install folder. The engine's config lookup points
    there (`XDG_CONFIG_HOME` on Linux; `APPDATA` and `PROGRAMDATA` on Windows, in the engine's environment only). Already
    covered by the `.prompit_*/` line in `.gitignore`; the shell must leave it writable as it does `.prompit_loop/`.
  - **On Windows, the engine's own `%APPDATA%` files move there too**, such as NVIDIA's shader cache. The shell's own
    environment is unchanged.
  - **No launch-line change and no new module.** `prompit_engine.ts` and `prompit_secondary.ts` change, so the manifest
    needs re-signing after the merge.
  - **Not verified:** on Windows or inside the desktop app. The PR's real-binary test ran llama.cpp b11977 on Linux.
- **v12.77 (29 October 2026) carries all of the above** (AUD, DCN, EMB, the closed outside settings, and pull requests #1
  to #8), brought into WR from main as GitHub Desktop had pulled it, with the three EMB tests made to run on Windows.
  **MERGED to main 29 October 2026** (the operator's "merge"; re-signed, **113 files**, key d7b6; the 4 new modules are
  in the signed set, so `build/prompit` carries 113).
  - **No shell change for the ports:** the build copies `prompit.bat`'s `--allow-net` line, which lists 8080 to 8083.
  - **Rebuild from the SIGNED main only.** Main as pulled (26 signed files changed, 4 new modules unsigned) fails `prepare.ts`'s verify,
    as it should. A pull of an unsigned commit into main does that every time: bring cloud work through WR instead.
  - **Seen on Windows (the VM, llama.cpp b11977, outside the desktop app):** AUD transcribed a 7 s WAV in 9 s on the CPU;
    DCN's engine started on 8082, 127.0.0.1, `--no-webui`, its key in `LLAMA_API_KEY` and not on the command line, and
    stopped on STOP; no llama-server outlived PROMPIT. EMB could not run: no EmbeddingGemma 2 model file was there (the
    `mmproj-` file is its encoder, and was refused as the model).
  - **Still not verified:** inside the desktop app; the microphone in WebView2; EMB with a real model.
  - **Linux:** the signed v12.77 on the operator's Linux VM, suite 1,708 / 0 / 15, courier 274 / 0, bubblewrap 0.11.1.
  - **The shell's copy of `parsePortArg` (0.2.57):** `scripts/prepare.ts`'s `portAllowed` refuses a block that covers 8080
    to 8083, as PROMPIT does since v12.77 (it knew only 8080), and `prepare_test.ts` pins the launch lines with 8081 to
    8083. The shell's 8700 was never affected. The port test was seen to fail with the old rule.
  - **Desktop 0.2.57 carries it and was installed on the Windows VM on 29 October 2026:** manifest 2c2b59f280447289,
    verify OK 113, deno 2.9.8 (92439780), installer 32,986,989 bytes, 283 marker rows True (seven were False before: the
    six v12.77 rows and the v12.72 `loopToolsFor` row, reworded because v12.77 widened that function). The courier task
    was stopped for the install and is running again. The Linux `.deb` (45.6 MB) is built; installing it needs sudo.
- **v12.78 (29 October 2026) carries the AUD follow-ups above** (pull request #9), brought into WR from main as GitHub
  Desktop had pulled it. **MERGED to main 29 October 2026** (the operator's "merge"; re-signed, **113 files**, key d7b6;
  no new module, so `build/prompit` still carries 113).
  - **No shell change:** no new port, launch flag or module; `prepare.ts`'s port rule (0.2.57) already covers 8080 to 8083.
  - **Rebuild from the SIGNED main only.** Main as pulled (14 signed files changed) failed verify, as it should.
  - **Desktop 0.2.57 carries v12.77, not v12.78.** The app gets v12.78 only with a 0.2.58 built from this signed main.
  - **Seen on Linux only** (the Linux VM, outside the desktop app): a reply read aloud into a WAV, that WAV transcribed
    back, STOP ALL unloading the kept-loaded audio engine, and a normal stop leaving no llama-server.
  - **Still not verified:** v12.78 on Windows; inside the desktop app (sound out through Web Audio, Alt+S reaching the page,
    the microphone in WebView2 and WebKitGTK).
  - **Installed on the Windows VM 29 October 2026** (`archive/v1278-desktop/*0258*`, made from 0.2.57's): installer exit
    0, manifest 406237ac, verify OK 113, deno 2.9.8 (92439780), the courier task stopped for the install and running
    again (report 4 s old), every marker True (the five v12.78 rows False before). The page's audio side not tried.
  - **Desktop 0.2.58 carries it (built 29 October 2026):** main's `dist/` rebuilt from the
    signed v12.78 and signed (48 files, verify OK), the Linux archive from it (57 files); `prepare.ts` took PROMPIT v12.78
    from the signed main (122 files, manifest sha256 406237ac…); the Linux build said its release matches main (47
    shared signed files). Built with `PROMPIT_DESKTOP_UNRELEASABLE=1`: `PROMPIT_0.2.58_x64-setup.exe` (33,015,045 bytes,
    sha 966612d9…) and `build\linux\PROMPIT_0.2.58_amd64.deb` (45,646,496 bytes, sha 39c6dd82…). Desktop tests 23 + 15 +
    34 ok. No shell change, so no new marker rows are owed beyond v12.78's own.
- **v12.79 (30 October 2026): EMB fixed against the real model. MERGED to main 30 October 2026** (the operator's
  "merge"; re-signed, **113 files**, key d7b6; no new module, so `build/prompit` still carries 113). The vector width is the
  model's answer (EmbeddingGemma 2: 512 in its header, 768 out); a picture goes with the marker llama-server gives in
  `/props`; every index is built once again; a failed build is said in the record and under EMB, and the two-minute
  pass waits 30 minutes on the same files. `prompit_embed.ts` and `prompit_ui_profiles.js` change (both signed).
  - **No shell change:** no port, flag, folder or module. The desktop app gets it only with a 0.2.59 built from the
    signed main after the merge.
  - **Desktop 0.2.59 carries it (built 30 October 2026, `archive/v1279-desktop/`):** v12.78's `dist/` and 0.2.58's Linux
    archive backed up first (`<backup-folder>`, hash-checked); main's `dist/` rebuilt from the
    signed v12.79 and signed (48 files, verify OK), the Linux archive from it (57 files); `prepare.ts` took PROMPIT v12.79
    from the signed main (122 files, manifest sha256 b2b8c4f6…); the Linux build said its release matches main (47
    shared signed files). Built with `PROMPIT_DESKTOP_UNRELEASABLE=1`: `PROMPIT_0.2.59_x64-setup.exe` (32,998,504 bytes,
    sha 3f778869…) and `build\linux\PROMPIT_0.2.59_amd64.deb` (45,648,628 bytes, sha 7bc54bbb…). Desktop tests 23 + 15 +
    34 ok. Main verify OK 113 after, no key beside it or in `dist/`.
  - **Seen on Windows** (the PC, the real model, outside the desktop app): v12.78 indexed 0 of 3 files, v12.79 3 of 3.
  - **Installed on the Windows VM 30 October 2026** (`archive/v1279-desktop/*0259*`, made from 0.2.58's): installer exit
    0, manifest b2b8c4f6, verify OK 113, deno 2.9.8 (92439780), the courier task stopped for the install and running
    again (report 4 s old), every marker True (only the five v12.79 rows False before).
  - **Not verified:** EMB in the desktop app (installed, not yet run there); Linux with the real model.
- **v12.80 (30 October 2026): SPEED under LOOP METRICS. MERGED to main 30 October 2026** (the operator's "merge";
  re-signed, **113 files**, key d7b6; no new module, so `build/prompit` still carries 113; the cloud thread's PR #10, branch
  `claude/project-thread-ux8rzy`, merged on GitHub and pulled into main by the operator; main then failed verify on the
  four files below until the merge re-signs them; the contract kept main's side of the conflict and this note restores the
  PR's):
  - **What the desktop will see:** when a Pump or Prop task ends, the green LOOP METRICS note gains a `SPEED:` line
    between it and the ENGINE line, with the task's average generation and prompt-reading speed from llama.cpp's own
    timings. Stored in the chat and in `LOOP_DONE`'s `metrics_note`, as the rest of the note is.
  - **For the shell:** `prompit_request.ts`, `prompit_stream.ts`, `prompit_loop.ts` and `prompit_run.ts` change, so the
    manifest needs re-signing after the merge. No new module, page file, route, port, permission or network destination.
  - **Seen with the real engine** (the Windows VM, llama.cpp b11977, outside the desktop app; register §4.6fu): PROMPIT's
    figures equal llama-server's own per request, a cut request adds none, the line as computed by hand.
  - **Desktop 0.2.60 carries it (built 30 October 2026, `archive/v1280-desktop/`):** v12.79's `dist/` and 0.2.59's Linux
    archive backed up first (`<backup-folder>`, hash-checked); main's `dist/` rebuilt from the
    signed v12.80 and signed (48 files, verify OK), the Linux archive from it (57 files); `prepare.ts` took PROMPIT v12.80
    from the signed main (122 files, manifest sha256 f8d9ac14…); the Linux build said its release matches main (47 shared
    signed files). Built with `PROMPIT_DESKTOP_UNRELEASABLE=1`: `PROMPIT_0.2.60_x64-setup.exe` (33,010,961 bytes, sha
    83597d52…) and `buildlinuxPROMPIT_0.2.60_amd64.deb` (45,648,920 bytes, sha 0d8e6e09…). Desktop tests 23 + 15 + 34
    ok. Main verify OK 113 after, no key beside it or in `dist/`.
  - **Installed on the Windows VM 30 October 2026** (`archive/v1280-desktop/*0260*`, made from 0.2.59's): installer exit
    0, manifest f8d9ac14, verify OK 113, deno 2.9.8 (92439780), the courier task stopped for the install and running
    again (report 2 s old), every marker True (only the four v12.80 rows False before).
  - **Not verified:** inside the desktop app; a whole Pump or Prop task showing the line; Linux.
- **v12.81 (30 October 2026): THE RUN CARD under LOOP METRICS, and hold to talk. MERGED to main 30 October 2026** (the
  operator's "new update to resign"; PRs #11 and #12 from cloud branches, one version; re-signed, **113 files**, key d7b6;
  no new module). Hold to talk is the AUD note above ("Hold to talk"); the run card is below.
  - **What the desktop will see:** when a Pump or Prop task ends, one more green note under LOOP METRICS grades the run
    (`RUN CARD: Outcome … · Coherence … · Continuation … · Guidance …`, then one line per part). Stored in the chat and in
    `LOOP_DONE`'s new `run_card` field (null when the run took no step). A Prop task's record gains an optional `card`,
    shown as plain text when its row under LOGS is opened.
  - **For the shell:** no new module (the card lives in `prompit_loop.ts` beside LOOP METRICS), so the signed file count
    is unchanged. `prompit_loop.ts`, `prompit_looptypes.ts`, `prompit_run.ts`, `prompit_propstore.ts`,
    `prompit_ui_propdesk.js`, `prompit_ui_wire.js` and `prompit.css` change, so the manifest needs re-signing after the
    merge. No route, port, permission, page file or network destination.
  - **Not verified:** inside the desktop app, on Windows, or with a real model (cloud tests drive the loop with a scripted
    stand-in).
  - **The desktop app gets both only with a 0.2.61** built from the signed main after the merge; no shell change.
- **v12.82 (30 October 2026): PRACTICE in PROJECTS. MERGED to main 30 October 2026** (the operator's "There's another
  merge that needs resign"; the cloud thread "Make model orchestration coherent", PR #13 (47935f8), merged on GitHub and
  pulled into main by the operator after committing v12.81; re-signed, **113 files**, key d7b6; no new module; the
  contract kept main's side at the pull and this note restores the PR's):
  - **What the desktop will see:** a PRACTICE row under OPEN A FOLDER (a task picker and a button). It borrows the folder
    picker (`dirTarget = "practice:<id>"`), makes a new folder inside the chosen one, opens it in Pump and fills the
    message box; nothing is sent. `/api/config` gains `practice` (each task's id, title and goal).
  - **For the shell:** `POST /api/projects` accepts `scaffold_type: "practice:<id>"` and refuses it for a folder that is
    already there. No new module, route, port, permission or network destination. `index.html`, `prompit_ui_projects.js`,
    `prompit_ui_engine.js`, `prompit_ui_init.js`, `prompit_rules.ts` and `prompit_projects.ts` change.
  - **Not verified:** inside the desktop app or any browser, or with a real model (the suite, run on Windows, drives the
    server side and the page's handlers with stand-ins).
  - **The desktop app gets it only with a 0.2.61** built from the signed main (with v12.81); no shell change.
- **v12.83 (30 October 2026): DCN SHARES THE MACHINE (PR #14), and THE BACKGROUND RE-INDEX WAITS FOR THE OTHER MODELS
  (PR #15). MERGED to main 30 October 2026** (the operator's "Sign both"; both from the cloud thread "Make model
  orchestration coherent", one version; re-signed, **113 files**, key d7b6; no new module). The two PRs' own notes:
- **#14 (8b4c408): DCN SHARES THE MACHINE.**
  - **What the desktop will see:** STOP ALL unloads the decision model without "and the engine", and says so in its
    notice. After a failed load, a Pump prompt or Prop task does not load the same model again for 10 minutes (its
    `route` audit line says why); START under DCN tries at once. A run stopped while DCN loads stops waiting for it.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_decision.ts`,
    `prompit_api.ts`, `prompit_propdesk.ts` and `index.html` (DCN's IDLE UNLOAD help) change, so the manifest needs
    re-signing after the merge.
  - **Not verified:** inside the desktop app, on Windows, or with a real decision model (cloud tests use stand-ins).
- **#15 (a83897a): THE BACKGROUND RE-INDEX WAITS FOR THE OTHER MODELS.**
  - **What the desktop will see:** EMB's two-minute background re-index also waits, and stops between files, while the
    audio model is in use, the decision model is asked or loading, or a picture is made. Nothing else changes.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_embed.ts` changes (it
    now imports `prompit_decision.ts` and `prompit_imagegen.ts`, both below it), so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with real models.
  - **The desktop app gets v12.81 to v12.83 with a 0.2.61** built from the signed main; no shell change.
- **v12.84 (30 October 2026): ONE SECONDARY MODEL LOADS AT A TIME. MERGED to main 30 October 2026** (the operator's
  "Re-sign and build desktop"; the cloud thread "Make model orchestration coherent", PR #16 (5bfc715); re-signed, **113
  files**, key d7b6; no new module):
  - **What the desktop will see:** the audio, decision and embedding models load one at a time, and none starts while
    the text model loads; one that waits says so in the Shell pane. The text model's start is unchanged (it never waits).
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_secondary.ts` changes,
    so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with real models (no llama-server in the cloud; the turn is
    tested on its own).
- **Desktop 0.2.61 BUILT 30 October 2026** (the operator's "build desktop"), from the signed v12.84 main: v12.81 to v12.84,
  no shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); v12.80's dist and
  0.2.60's archive backed up first (`<backup-folder>`). `PROMPIT_0.2.61_x64-setup.exe` (33,030,063
  bytes, sha 9dba64e6...) and `PROMPIT_0.2.61_amd64.deb` (45,657,232 bytes, sha c40b539a...), both
  `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 + 34 ok.
  - **Found:** `build\prompit` held a PROMPIT's runtime state (chats, snapshots, an EMB index, a 90 MB NVIDIA compute
    cache, `prompit_state.json`) from a run of that copy on 30 October, 04:25 to 04:50; `prepare_test.ts`'s installer
    list refused it. `prepare.ts` deletes and rebuilds that folder on every run, so none of it could ship, but the
    build would have deleted it: copied first into the backup (`desktop-build-prompit-runtime/`, 52 files, hashed).
  - **Installed on the Windows VM** the same evening (the operator's "update windows vm"; scripts
    `archive/v1284-desktop/*0261*` from 0.2.60's): installer exit 0, manifest 739a60b5, verify OK 113, Deno 2.9.8, every
    marker true (seven new for v12.81 to v12.84), the courier back. Its llama.cpp checked first: b11977 CUDA, the
    cuBLAS and cudart DLLs beside `llama-server.exe`, driver 617.14, CUDA0 found. The `.deb` waits for the operator's sudo.
- **Finding, 30 October 2026 (Linux VM, the desktop app, not fixed):** six llama-server crashes (29 Oct 19:31-19:35 UTC,
  30 Oct 09:32-09:33 UTC), every one inside the vision encoder (`clip_encode`) reading an image on the profile Primo
  (Qwen3.8-27B-UD-Q4_K_M, MTP, Q27b-mmproj-BF16, CTX 40,960, f16 KV): first `cublasGemmEx` "the requested
  functionality is not supported", then on each restart `ggml_cuda_pool_vmm::alloc` (the CUDA memory pool). The last
  fit for those settings is 19,796 MiB of the card's 20,027 free, so an image has about 230 MiB to work in. The CUDA
  files are right (b11977 CUDA 12.8, cudart/cuBLAS 12.8 beside llama-server and resolved from there, CUDA0 found,
  driver 595.99.02 / CUDA 13.2). Cause not proven by a rerun; the memory pool failing points at the card being full.
  PROMPIT moves the encoder to the CPU with MTP only on a "tight" or worse verdict, and "tight" needs a reserve that
  is 0 off Windows, so on Linux a load that fits by 230 MiB keeps the encoder on the card. Nothing changed; offered.
- **v12.85 (31 October 2026): VIDEOS (VDO). MERGED to main 31 October 2026 (#19), not re-signed yet; the UI review below is on the branch, NOT merged** (the operator's "Go. Prioritize safety and sandbox,
  monitoring, but of course make sure it will be fully supported and work properly. Make sure the routing works too"; one
  version; **re-signing needed**: one more signed file, so the set goes from 113 to **114**; PROMPIT_VERSION and the
  manifest were not changed on the branch):
  - **What it is:** text to video with stable-diffusion.cpp's `sd-cli` in its video mode (`-M vid_gen`), the same program
    IMG runs, for three families: LTX-2.x (sound with every video), Wan 2.x (silent) and MiniMax-H3 (stereo sound with its
    audio VAE). A video is made from words alone: no flag that reads another file (a start image, a reference video or
    sound) is ever passed. A video takes the image job's slot, so START's refusal, a Prop's wait, STOP ALL and the
    re-index's wait cover it. The text engine is stopped for each video; after a Prop's video, or a prompt the decision
    model sent straight to the image or video model, it stays unloaded until something needs text.
  - **The shell ships no new program.** `sd-cli` is still the operator's own install, run outside the sandbox under the
    engine's Job Object on Windows (`confineEngine`), as for pictures. Before a video PROMPIT runs `sd-cli --help` once per
    build (by its path, size and time) to learn whether it has the family's video mode.
  - **A new signed server module:** `prompit_videogen.ts` (in `INTEGRITY_SERVER_MODULES` and the packager's list).
  - **New folders:** `.prompit_videos/` beside the server, one job's prompt and video at a time, emptied as each ends;
    operator data, never shipped (`MUST_NEVER_SHIP`). `<courier>/outbox-videos/`, where PROMPIT freezes the bytes the
    operator approved, named by their SHA-256, swept like `outbox-images/`.
  - **The sandboxed worker** has one more request, `media`: for that call only, its `--allow-read` also names the video
    job's folder (`--allow-write` stays the project), and it copies the .webm in itself, checking the path, that the source
    is a plain file outside the project, the size (250 MB at most) and the WebM header, before and after the copy.
  - **Routes added (behind the launch token, like every `/api`):** `GET /api/video/status` (reads only; on the suite's list
    of GETs), `POST /api/video/settings`, and `GET /api/outbox/video?project=&name=` (the video a pending or held request
    names, read under the project's read rules and served `default-src 'none'`, `nosniff`, `no-store`, its SHA-256 in
    `x-prompit-video-sha256`; the approval window plays it, and the approval must name that hash).
  - **The page's CSP gains `media-src 'self' blob:`** (it fell back to `default-src 'self'`): the approval window plays a
    blob the page made of the bytes it fetched. **A shell that sets its own CSP must add the same**, or that window cannot
    play the video and refuses to approve it.
  - **Socket frames:** `IMAGE_STATUS`'s payload gains `kind` (`"image"` or `"video"`); `LLAMA_LOG` lines from a video carry
    `src: "video"`. Nothing new carries a `tab_id`.
  - **The preview port** answers byte ranges for a `.webm` (`Accept-Ranges`, 206 with `Content-Range`, 416 past the end,
    `Content-Length` on a video), so the player can seek. Its CSP and other headers are unchanged.
  - **Settings added to the state file:** `video_setup`, `videos_off`, and `videos` (kept only as `true`) beside `images`
    on each connector under `connectors`.
  - **Alert kinds added:** `video-tool` (info), `video-failed` and `video-engine` (warn), `videos-on` (info). The courier
    has words for each, so **the couriers need "update code"**.
  - **The courier's code changed** (`courier.ts`, `discord.ts`, `email.ts`, `images.ts`, `outbox.ts`, `telegram.ts`): an
    approved request may carry one video, sent by Telegram's `sendVideo` (50 MB), as a Discord attachment (20 MB) or an
    email attachment (`video/webm`, 18 MB), at most 10 a day per connector. **A request that names a video always waits
    for a person:** no rule sends one, on PROMPIT's side or the courier's. No new network destination: the same Telegram,
    Discord and SMTP hosts. A courier older than this change is refused approvals of video requests until it is updated; under an auto rule it
    may send such a request's words without its video until then.
  - **The window:** a VDO button in the engine settings' TYPE row, after IMG, and its section (`#eng-video`); a Videos tick
    in each of the Discord, Telegram and Email windows; OUTBOX rows name a request's video. The title bar, the header and
    the window buttons are unchanged.
  - **What the desktop will play:** sd-cli writes VP8 with PCM sound in a Matroska file. Chromium, and so WebView2,
    plays both; Firefox plays the picture without the sound.
  - **Verified in the cloud (31 October 2026):** the suite, 1,757 passed and the 11 that fail on main in the cloud (no
    systemd user manager, no FFI, no CLAUDE.md, an unsigned copy); the courier's own tests, 281 passed; the security
    audit, 78 PASS; `deno task check` and `deno task ui` clean. In Chromium, against a copy of the server: VDO shows each
    family's own rows; an sd.cpp-style WebM (VP8 and PCM in Matroska) plays through PREVIEW with its sound decoded, seeks,
    and its range request is answered 206; the approval window plays a request's video under the page's CSP and answers
    the SHA-256 of the file; FRAME RATE offers each family's rates and moves LENGTH's cap with them.
  - **An independent review of the branch (31 October 2026)** found no way for a video to leave without approval, no flag
    injection and no way out of the project, and six defects, each fixed with a test: the approval window did not play
    the video it approved (it does now, and approves the hash of what it played, or nothing if it could not play it);
    every OUTBOX list read and hashed every video again (the hash is now kept while the file is unchanged, and an approval
    still reads the bytes); Wan videos were written at sd-cli's default 24 fps (16 is now passed); CHECK BEFORE LEAVING
    tried to load the Videos profile as an engine; a copy stopped midway left its partial file in the project; and the
    preview stated a video's length from before it opened the file.
  - **A second code review (31 October 2026)** found seven more, fixed with tests: Wan 2.2 TI2V 5B is a 24-fps model
    and was written at 16; the run's outbox check read and hashed a named video in full on every write (it now uses the
    list's kept hash); a video that landed before its copy was cut off was reported as not made (now judged by its bytes
    and said as written); the kept hash could be stale where a file system keeps no inode or coarse times (a file is now
    kept only once it was written more than 3 s ago); and three cleanups: one WebM check (the sandboxed worker keeps its
    own, held equal by a test), one command function for `/image` and `/video`, one wall check and one answer writer for
    the picture and video turns.
  - **FRAME RATE (the operator: "60 fps is the standard, if possible"):** a new VDO setting, `fps` in `video_setup`. LTX-2.x
    takes 24 or 60 and defaults to 60 (the model is conditioned on the rate; Lightricks' own first pass is 24); Wan 2.x 16
    or 24 by model; MiniMax-H3 24 only. LENGTH's cap is each family's most frames at the rate (LTX 8 s at 60). Wan and
    MiniMax-H3 cannot be made at 60 without interpolation, which PROMPIT does not do. Not verified on real hardware.
  - **The UI review (the operator approved items 1, 2, 4 and 10, 7 and 9 as amended, and B for 6, 31 October 2026):** the window
    only; no route, socket frame or file is added or removed. `GET /api/llama/status` and `LLAMA_STATUS` gain
    `searchNote` (where llama-server was looked for, while it is not found; `""` when found), for the engine chip's hover.
    The engine chip says `NO ENGINE · set up` in Pep, Pump and Prop when there is nothing to run text with; an empty chat
    in Pep or Pump says so with two buttons, SEND is off and THINKING hidden. The Shell and Review panel starts folded
    while it is empty until the operator folds or unfolds it, and `insp_collapsed` in the UI settings is now written only
    by the operator's own fold, unfold or Reset (absent means PROMPIT decides). DEPLOY opens with THIS INSTALL's
    **Next:** line. SETTINGS: the signing warning on its own line, **Change paths…**, SUBAGENTS as a switch. Each TYPE
    button has a green or grey dot. The Prop desk's SHOW ON THE DESK buttons stand two to a row, equal, at the PROPS
    panel's usual width (item 6, the operator's pick B). The title bar, the header layout and the window buttons are
    unchanged.
  - **References and placing (the operator, 31 October 2026: "Then no ffmpeg for now. Plan and implement"; picture
    references, exact placing on pictures and video start/end frames; PNG only; placed pictures up to 8 MB):**
    - **What it is:** an image block may begin with `ref: <png>` lines (up to 3; Qwen-Image 2.1 redraws from them, sd-cli's
      `-r` with `--llm_vision`) and `place: <png> [where] [N%]` lines (up to 4; laid on the finished picture exactly as they
      are); a video block with `start: <png>` and `end: <png>` (sd-cli's `--init-img` and `--end-img`, and Wan 2.1's
      `--clip_vision`). `make_image` gains `references` and `place`, `make_video` gains `start` and `end`.
    - **sd-cli never opens a project file.** The sandboxed writer (`prompit_writer.ts`, already signed; no new module)
      has two new requests: `refs` (read under `--allow-read=<project>,<job folder>`, write only the job folder: each PNG
      decoded under hard limits, 4096 px a side, 16 MB, every chunk's CRC, inflated to exactly its size, and written again
      as a plain PNG of its own) and `compose` (the job folder alone: the placed copies laid on sd-cli's picture). The
      `media` request gains `kind: "png"`, copying that picture in as a video is, at most 8 MB. sd-cli's `-r`,
      `--init-img` and `--end-img` take only those copies (sdArgsRefusal, videoArgsRefusal). No new program, no new route,
      no network.
    - **Settings added:** `image_setup.vision` (the mmproj file; references only when set), `video_setup.frames` ("off"
      by default, "start" or "both", the operator's word for what the video model takes) and `video_setup.clipVision`
      (Wan only). `GET /api/image/status` gains `models.vision`, `refs_max`, `places_max` and `placed_max_bytes`.
    - **The window:** IMG gains a VISION picker; VDO gains START FRAME and, for Wan, CLIP VISION. Each has its "?".
    - **A picture with placed images is a PNG up to 8 MB** (`PLACED_MAX_FILE_BYTES`); every other file keeps 2 MB. The
      connectors still send 4 MB a picture at most, so one over that is refused in the outbox with the reason.
    - **Re-signing:** files the manifest covers changed (the writer, the image and video modules, the run, the page).
  - **Not verified:** a real sd-cli or video model (none in the cloud: a shell script stands in for sd-cli); inside the
    desktop app; on Windows or macOS; real Telegram, Discord or email traffic with a video.

- **v12.85 MERGED and re-signed 1 November 2026** (the operator's "Re-sign, merge, then build desktop"): PRs #17 to #21, **114
  signed files**, key d7b6; suite 1,785 / 0 / 23 on a gate copy (one run before it lost render v12.4 REAL, the known real-Chrome
  flake), courier 281 / 0. **The couriers need UPDATE CODE.** No shell change is required by it: the page's CSP is the
  server's own, the shell's `csp` covers only its own window.
- **Desktop 0.2.62 BUILT 1 November 2026** (the operator's "Re-sign, merge, then build desktop"), from the signed v12.85 main, no
  shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up
  first (`<backup-folder>`). `PROMPIT_0.2.62_x64-setup.exe` (33,091,317 bytes, sha 7c8cd2f6...) and
  `PROMPIT_0.2.62_amd64.deb` (45,725,798 bytes, sha 9d947039...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 +
  34 ok. Not installed and not started yet.
- **Desktop 0.2.62 installed on the Windows VM, 1 November 2026** (scripts `archive/v1285-desktop/*0262*`): installer exit 0, manifest 808012d9, verify OK 114, Deno 2.9.8, 308 markers true (nine new for v12.85; two older rows moved to the
  code as #18 and #19 reshaped it, and all true on main first), the courier back. **That courier still runs its old code:
  `images.ts` has no video half until UPDATE CODE is pressed there.** C: has 5.1 GB free. The `.deb` waits for the operator's sudo.
- **Next version (cloud thread "Make model orchestration coherent", not merged): DONE IS THE WHOLE RUN'S.**
  - **What the desktop will see:** a cycle's handoff note (in the chat's cycle notes and the opening of the next cycle)
    lists what earlier cycles of the run did under DONE, at most 12 lines, the oldest counted on one line. The chat's
    line for each handoff says the run's total: `handoff from cycle N · X done so far, Y next`. Nothing else.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_loop.ts` and
    `prompit_ui_wire.js` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real model (the loop is driven by a scripted stand-in).
- **v12.86 MERGED and re-signed 2 November 2026** (the operator's "another re-sign, merge, desktop buiild"): PRs #22 and #23, **114
  signed files**, key d7b6; suite 1,788 / 0 / 23 on a gate copy, courier 281 / 0. **For the shell:** the page's PROVIDER has only
  None and llama.cpp now; a folder stored on the removed Other local engine opens with no engine. No new module, route, port,
  permission or network destination, and the launch line's `--allow-net` list is unchanged; `prompit.bat` changed in one comment
  only, which the shell's launch parser does not read. The courier did not change.
- **Desktop 0.2.63 BUILT 2 November 2026** (the operator's "another re-sign, merge, desktop buiild"), from the signed v12.86 main, no
  shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up
  first (`<backup-folder>`). `PROMPIT_0.2.63_x64-setup.exe` (33,098,423 bytes, sha 0eda32bd...) and
  `PROMPIT_0.2.63_amd64.deb` (45,722,310 bytes, sha 0f45af6d...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 +
  34 ok. Not installed and not started yet.
- **Desktop 0.2.63 installed on the Windows VM, 2 November 2026** (scripts `archive/v1286-desktop/*0263*`): installer exit 0 in 9 s, manifest 783113bf, verify OK 114, Deno 2.9.8, 313 marker rows true (six new for v12.86, False there before the
  install), the courier back on the app's deno, report 3 s old. The VM's courier code already has the video half (`approvedVideo` in its `images.ts`), and v12.86 did not change the courier, so no UPDATE CODE is owed there. C: had 4.84 GB free before. The app itself was not started.
- **Next version (cloud thread "Make model orchestration coherent", not merged): DONE IS THE TASK'S.**
  - **What the desktop will see:** HANDOFF.md gains a `## DONE` section before `## NEXT`. A run whose mission line matches
    the file's starts from it: the first cycle's opening shows it, and the run's notes add to it (at most 12 lines).
    Another mission starts with none. An older HANDOFF.md without the section still loads. For the same mission, the chat's
    "X done so far" then includes earlier runs' work.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_handoff.ts`,
    `prompit_loop.ts`, `prompit_looptypes.ts` and `prompit_run.ts` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real model (the loop is driven by a scripted stand-in).
- **Next version (cloud thread "Make model orchestration coherent", not merged): THE OPENING FITS THE WINDOW.**
  - **What the desktop will see:** on a model context under about 31,000 tokens, a run's opening shows a shorter file list,
    project map, facts, recalled notes and files-seen list (together at most a quarter of the context), and the audit gains
    an `opening-fit` line. When fewer recalled notes fit than were recalled, the chat's and the audit's recall lines end
    ", N shown to the model". At 31,000 tokens and up, nothing changes.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_run.ts`,
    `prompit_looptypes.ts` and `prompit_embed.ts` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real model.
- **Next version (cloud thread "Make model orchestration coherent", not merged): NO TOOL LIST ON A SMALL WINDOW.**
  - **What the desktop will see:** on a model context under 16,384 tokens, Pump requests carry no tool schemas (the model
    uses fences, as it already may), the audit gains a `tools-off` line, and its `tool-calls` line reads "fences only"
    with that reason. At 16,384 and up, nothing changes.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_run.ts` changes, so the
    manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real model.
- **Next version (cloud thread "Make model orchestration coherent", not merged): SAMPLING AUTO.**
  - **What the desktop will see:** a SAMPLING group with an AUTO button (on by default) before TEMP, and a note under it.
    When the loaded model's file carries `general.sampling.*`, local requests send the file's temperature, top-p, top-k
    and min-p in place of the dials, `/api/llama/status` gains `modelSampling`, `/api/sampling` takes and returns
    `sampling_auto`, the ENGINE line adds "min-p N · sampling from the model file (AUTO)", and the exported settings
    table gains Min-p and Sampling rows. A model file without them, or AUTO off, sends what it sent before.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_gguf.ts`,
    `prompit_engine.ts`, `prompit_request.ts`, `prompit_state.ts`, `prompit_run.ts`, `prompit_chats.ts`, `prompit_api.ts`,
    `index.html`, `prompit_ui_engine.js` and `prompit_ui_init.js` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real model file that carries a recommendation (tested
    with hand-built GGUF headers).
- **Next version (cloud thread "Make model orchestration coherent", not merged): RECALL EACH CYCLE.**
  - **What the desktop will see:** in a Pump or Prop run with EMB set up, each cycle from the second looks up PROMPIT's
    memory again with the last handoff's NEXT items; the chat shows "recalled N note(s) for what is next" and the audit
    gains `recall-refresh` and `recall-refresh-failed` lines. Each transcript made by the audio model is also appended to
    a new record file, `transcripts.md` in the project's loop folder (rotated at 256 KB like `handoffs.md`), and indexed
    with the memory.
  - **For the shell:** no new module, route, port, permission or network destination; one new file in the loop folder.
    `prompit_embed.ts`, `prompit_loop.ts`, `prompit_looptypes.ts`, `prompit_run.ts` and `prompit_api.ts` change, so the
    manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with the real EmbeddingGemma 2 (tested with a stand-in
    embedding server).
- **Next version (cloud thread "Make model orchestration coherent", not merged): ATTACHED AUDIO TRANSCRIBED FIRST.**
  - **What the desktop will see:** in Pump and Prop with AUD set up, a `.wav`, `.mp3` or `.flac` attachment (project file
    or upload) is transcribed before the main model starts; the chat shows "transcribed the attached X" or why not, the
    model gets the transcript as an attachment, and the audit gains `transcribe` / `transcribe-refused` lines marked
    "attached". Nothing is written into the project.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_attachments.ts` and
    `prompit_run.ts` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with the real LFM3-Audio (tested with a stand-in transcriber).
- **Next version (cloud thread "Make model orchestration coherent", not merged): DCN SORTS EACH TASK.**
  - **What the desktop will see:** with DCN's routing ticked, the routing question also offers "answer" (only asks a
    question, nothing to write, change or run), and is asked with no image or video model set up too. A Pump prompt or
    Prop task DCN is at least THRESHOLD sure only asks a question runs on the text model without the review passes; the
    chat and the `route` audit line say so. Prompts with attachments are still not asked. The tick reads "Route
    questions, picture-only and video-only prompts in Pump and Prop", and the note under DCN names what is asked.
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_decision.ts`,
    `prompit_run.ts`, `prompit_api.ts`, `index.html` and `prompit_ui_profiles.js` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with the real d1-Omni-2B (tested with a stand-in answer).
- **v12.87 MERGED and re-signed 2 November 2026** (the operator's "re-sign merged PRs"): PRs #24 to #27, **114 signed files**, key
  d7b6; suite 1,799 / 0 / 23 on a gate copy, courier 281 / 0. **For the shell:** none of the four needs a shell change: no new module,
  route, port, permission or network destination, the launch line unchanged. Main's `dist/` and the desktop are still v12.86 (0.2.63):
  no build was asked for. The courier did not change.
- **Desktop 0.2.64 BUILT 2 November 2026** (the operator's "build deskop"), from the signed v12.87 main, no shell change. Main's `dist/`
  rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first
  (`<backup-folder>`). `PROMPIT_0.2.64_x64-setup.exe` (33,087,813 bytes, sha f05dd077...) and
  `PROMPIT_0.2.64_amd64.deb` (45,727,990 bytes, sha 381ee092...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 + 34 ok.
  Not installed and not started yet.
- **Desktop 0.2.64 installed on the Windows VM, 2 November 2026** (scripts `archive/v1287-desktop/*0264*`): installer exit 0 in 9 s, manifest 3299bcc1 = main's, verify OK 114, Deno 2.9.8, 319 marker rows true (seven new for v12.87, False there before the
  install; the carryDone row re-aimed, as #24 moved the function on purpose), the courier back on the app's deno, report 3 s old, its code unchanged by
  v12.87, so no UPDATE CODE. C: had 4.83 GB free before. The app itself was not started.
- **v12.88 MERGED and re-signed 2 November 2026** (the operator's "Fix and sign"): PRs #28 to #30, plus one fix found reading #28: TRANSCRIBE on
  the page of a file under `deny-read:` or `canary:`, or on the sensitive list, no longer adds its words to PROMPIT's memory (`rememberPageTranscript`, audit kind
  `transcribe-not-remembered`); the transcript is still written beside the file. **114 signed files**, key d7b6; suite 1,810 / 0 / 23 on a gate copy, courier 281 / 0.
  **For the shell:** no shell change: no new module, route, port, permission or network destination, the launch line unchanged; the transcribe
  route's answer is the same. Main's `dist/` and the desktop are still v12.87 (0.2.64): no build was asked for. The courier did not change.
- **Desktop 0.2.65 BUILT 2 November 2026** (the operator's "build deskttop"), from the signed v12.88 main, no shell change. Main's `dist/`
  rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first
  (`<backup-folder>`). `PROMPIT_0.2.65_x64-setup.exe` (33,101,133 bytes, sha e6e4e5f1...) and
  `PROMPIT_0.2.65_amd64.deb` (45,728,448 bytes, sha 723e1bb4...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 + 34 ok.
  Not installed and not started yet.
- **Desktop 0.2.65 installed on the Windows VM, 2 November 2026** (scripts `archive/v1288-desktop/*0265*`): installer exit 0 in 9 s, manifest ed0a8cc7 = main's, verify OK 114, Deno 2.9.8, 325 marker rows true (eight new for v12.88, False there before the
  install, each checked first to be in main and not in v12.87), the courier back on the app's deno, report 3 s old, its code unchanged by v12.88, so no UPDATE
  CODE. C: had 4.8 GB free before. The app itself was not started, so nothing of v12.88 has run on the VM: this proves the files landed, not how they behave.
- **Next version (cloud thread "Fix VDO video generation", not merged): LTX VIDEOS THAT ARE NOT BLANK** (the operator's video
  fix map, F1, F2, F3 and F13).
  - **What the desktop will see:** sd-cli's LTX line gains `--flash-attn auto,te=off --attn-scale 0.0078125`. LTX-2.x defaults
    to 24 fps (60 kept as a choice) and is held to 305 frames, so LENGTH caps at 12 s at 24 and 5 s at 60; a stored setup
    longer than that is brought down. A blank video (8 or more identical frames, and the sound pinned at full scale when
    it has sound) is refused and not written. `GET /api/video/status` gains `encoder_warning` (a string, or null), shown
    under VDO when the LTX text encoder is mostly Q4_K.
  - **For the shell:** no new module, route, port, permission or network destination; the launch line is unchanged.
    `prompit_videogen.ts`, `prompit_gguf.ts`, `prompit_profiles.ts`, `prompit_api.ts`, `prompit_ui_profiles.js` and
    `index.html` change, so the manifest needs re-signing.
  - **Not verified with the real sd-cli**, on Windows, or inside the desktop app (sd-cli is a shell script stand-in in the suite).
- **Next version after that (same cloud thread, not merged, to merge after the one above): VIDEO FIXES F4 TO F12.**
  - **What the desktop will see:** LTX sizes are made at multiples of 32 (1280x736, 736x1280, 960x544, ...); an asked 1280x720 is
    made as 1280x736. The image/video job stage gains `"decoding"` (chip DECODING VIDEO) after sd-cli's `sampling completed`.
    VDO refuses a text encoder in a model or VAE row, and a VAE in a model or encoder row. A crash exit is named. Each sd-cli run
    keeps a redacted log in `.prompit_videologs/` beside the server, and the audit line names what made the video. An empty
    PROVIDER is refused instead of falling back to local. A `write_file` fence label is read like `file`.
  - **For the shell:** no new module, route, port, permission or network destination; the launch line is unchanged. A new
    folder `.prompit_videologs/` is written beside the server. Signed files changed: `prompit_videogen.ts`, `prompit_gguf.ts`,
    `prompit_profiles.ts`, `prompit_imagegen.ts`, `prompit_loop.ts`, `prompit_looptypes.ts`, `prompit_run.ts`,
    `prompit_request.ts`, `prompit_stream.ts`, `prompit_actions.ts`, `prompit_projects.ts`, `prompit_ui_chat.js`,
    `prompit_ui_engine.js`, `prompit_ui_profiles.js`, so the manifest needs re-signing.
  - **Not verified with the real sd-cli**, on Windows, or inside the desktop app.
- **Next version (cloud thread "Fix VDO video generation", not merged): F14 OF THE VIDEO FIX MAP.**
  - **What the desktop will see:** an LTX video over 120 million pixels (width x height x frames) is refused before
    sd-cli starts when the machine is short of memory: Linux under 32 GiB of RAM, Windows under 30 GiB of RAM plus page
    file (`GlobalMemoryStatusEx`'s `ullTotalPageFile`). A reading that fails refuses nothing.
  - **For the shell:** no new module, route, port, permission or network destination; the launch line is unchanged.
    Signed files changed: `prompit_videogen.ts`, `prompit_engine.ts`, `prompit_pty.ts`, so the manifest needs re-signing.
  - **Not verified with the real sd-cli**, on Windows (the page-file reading runs only there), or inside the desktop app.
- **v12.89 MERGED and re-signed 3 November 2026** (the operator's "Resign, merge, then build desktop"): PRs #31 to #33, the three sections above, the video fix map's F1 to F14. **114 signed files**, key d7b6;
  suite 1,825 / 0 / 26 on a gate copy, courier 281 / 0. **For the shell:** no shell change: no new module, route, port, permission or network destination, the launch line unchanged. A new folder `.prompit_videologs/`
  is written beside the server. The courier did not change. **Never run:** PROMPIT making a video with these changes, on any machine, with the real sd-cli or inside the desktop app; the new readers were run here
  against real videos, encoders and logs (register §4.6gd).
- **Desktop 0.2.66 BUILT 3 November 2026** (the operator's "Resign, merge, then build desktop"), from the signed v12.89 main, no shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it
  (57 files); the previous ones backed up first (`<backup-folder>`). `PROMPIT_0.2.66_x64-setup.exe` (33,098,610 bytes, sha 8f0eed13...) and `PROMPIT_0.2.66_amd64.deb` (45,735,176 bytes, sha c4c604d4...), both
  `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 + 34 ok. Not installed and not started yet.
- **v12.90 MERGED and re-signed 3 November 2026** (the operator's "merge, then build desktop with the fix"): LTX-2.5's two VAEs are refused in a VDO model, high-noise or encoder row, by their headers (`isVideoVaeHeader`; the IMAGE pickers unchanged), and `.prompit_videologs` is on the packager's never-ship list.
  **114 signed files**, key d7b6; suite 1,826 / 0 / 26 on a gate copy, courier 281 / 0. **For the shell:** no shell change: no new module, route, port, permission, folder or network destination, the launch line unchanged. The courier did not change. **Never run:** PROMPIT making a video with v12.89's or these changes (register §4.6ge).
- **Desktop 0.2.67 BUILT 3 November 2026**, from the signed v12.90 main, no shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first (`<backup-folder>`).
  `PROMPIT_0.2.67_x64-setup.exe` (33,107,765 bytes, sha 5c5cf599...) and `PROMPIT_0.2.67_amd64.deb` (45,735,580 bytes, sha 0594a057...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 23 + 15 + 34 ok. Not installed and not started yet. 0.2.66 was never installed; 0.2.67 replaces it.
- **First video through PROMPIT's code with the fix map, 3 November 2026, Ubuntu, 0.2.67's source, not the desktop window** (register, "First video through PROMPIT's own code"): real, 17 min, stages, log, audit and refusals all as built; the picture did not follow the prompt on that seed. **Still never run:** PROMPIT's line on the Windows VM's CUDA build, where the blank is; any video from inside the desktop app.
- **0.2.67 installed on the Windows VM, 3 November 2026** (the operator's "Windows is up... Run the tests"; scripts `archive/v1290-desktop/*0267*`): before: uptime 5 min, nothing but the courier running, v12.88, C: 5.96 GB free; installer hash equal; the 10 new marker rows False before; installer exit 0 in 10 s;
  manifest 3e5a71fb = the build's, verify OK 114, Deno 2.9.8, 336 marker rows true, courier Running on the app's deno, report 3 s old. Courier code unchanged, so no UPDATE CODE.
- **The blank-video fix on the CUDA build, first through PROMPIT's own code, 3 November 2026:** the installed 0.2.67's modules copied to a scratch folder (`archive/v1290-merge/win-live/`: `live-vid1290.ts`, `run1290.ps1`, `task1290.cmd`), run from a one-off /IT task at
  Medium integrity (`integrity.txt` recorded it), on a copy of the app's settings with Q8_0 as the encoder and the size per run. NOT the desktop window. Same prompt each time, "Make a 5 second
  video of a fluffy, cute cat jumping", random seed, routed by the decision model at 94%. **None blank**, sd-cli's log says flash attention on (CUDA MMA) each time:
  768x512, 25 frames at 24 fps, 287 s, 1,103,347 bytes, seed 1013656899: 25 different frames, sound peak 25,222, furry pink-white creature in a forest, more blur than a clear cat.
  1280x736, 121 frames at 24 fps (the default size), 860 s, 14,106,574 bytes, seed 1216014336: 121 different frames, sound peak 4,498, a clear fluffy white kitten in a bright scene, card 18,626 MiB, RAM low 134 MiB, commit peak 27,781 of 32,759 MiB.
  768x512, 297 frames at 60 fps, 798 s, 12,828,805 bytes, seed 1090162047: 297 different frames, sound peak 476 of 32,767 (close to silent), a clear white cat on its hind legs by a candle, a blurred second cat-like shape behind it, card 18,604 MiB, RAM low 141 MiB, commit peak 27,714 of 32,759 MiB.
  The two longer ones were judged from three frames each by me, so whether it JUMPS was not judged. Blank judge accepted all three, content checked in the webm itself, hashes equal to the VM's copies.
  No sd-cli or llama-server left, VM scratch and scripts removed, the operator's settings not touched: their VDO TEXT ENCODER still names the removed Q4_K, which they must re-point to Q8_0.
  Why Vulkan and CUDA differ, and why the 1280x736 x 297 fog from the earlier run, were not re-tested. Still never run: a video from inside the desktop window.
- **Next version (cloud thread "Security vuln check", not merged): MIROSTAT OFF ON EVERY ENGINE.**
  - **What the desktop will see:** nothing. Every llama-server PROMPIT starts (text, AUD, DCN, EMB) ends its command line
    with `--mirostat 0` where the build's `--help` lists it, so a model file's `general.sampling.mirostat` cannot switch on
    a sampler with an unfixed crash (CVE-2026-116467). The file's other sampling (SAMPLING AUTO) is unchanged.
  - **For the shell:** no new module, route, port, permission, folder or network destination. Signed file changed:
    `prompit_engine.ts`, so the manifest needs re-signing.
  - **Not verified** on Windows or with a real model (proved with the b11977 Linux binary and a hand-built GGUF).
- **v12.91 MERGED and re-signed 3 November 2026:** PRs #34 (coding checks in Pump), #35 (`--mirostat 0`), #36 (AGPL-3.0-only); `.prompit_embed` on the never-ship list; LTX-2.5's two VAEs refused in each other's VDO rows; **a sandbox script's analysis and its run are handed one config (`scriptConfigFlag`), which closes a read of any file through a subfolder's `deno.json`.**
  **114 signed files**, key d7b6; suite 1,838 / 1 / 26 on the first run (render v12.4 REAL, a Chrome wait of about 20 s; alone 4 of 5 passed), then 1,839 / 0 / 26 on a gate copy, courier 281 / 0. **For the shell:** no shell change: no new module, route, port, permission, folder or network destination, the launch line unchanged. The courier did not change. **Not verified:** Linux, the Windows VM and the desktop window (register §4.6gf).
- **Desktop 0.2.68 BUILT 3 November 2026**, from the signed v12.91 main, no shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first (`<backup-folder>`).
  `PROMPIT_0.2.68_x64-setup.exe` (33,127,033 bytes, sha 46f91266...) and `PROMPIT_0.2.68_amd64.deb` (45,753,032 bytes, sha 5dc1fe5c...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`. Not installed and not started yet.
- **Desktop 0.2.68 installed on the Windows VM, 3 November 2026** (scripts `archive/v1291-desktop/*0268*`): before: uptime 4 min, RDP Active, the courier only, v12.90, C: 5.92 GB free; installer hash equal 46f91266; the 12 rows that had to change read False before (the 11 new ones and v12.58's, whose pattern moved with PR #34 and was re-aimed at the new call).
  Installer exit 0 in 9 s, manifest 30a0a571 = the build's, verify OK 114, Deno 2.9.8, all 346 marker rows true, courier Running on the app's deno, report 3 s old. Courier code unchanged, so no UPDATE CODE. The app itself was not started, so nothing of v12.91 has run on the VM: this proves the files landed, not how they behave.
  **Cleaned on the operator's "cleanup any test or installer file":** 92 of my files in the home folder and Downloads (every install, task, marker, state, verify and wait script back to 0.2.57, the vm-*.ps1 looks, v1277-vm.tar 11 MB, the 0.2.67 and 0.2.68 installers), the old test folder zz_vid1288 (its results are in `archive/v1288-ltx/`) and 5 one-off install tasks; 77 MB gained, C: 5.99 GB free. Left: .claude.json, discord-read.before-clear-1238.json, two chrome-install logs, the models, sd.cpp, llama.cpp, the app, the courier, Gotify and the project folders.
- **Next version (cloud thread "Add audio model support", not merged): AUD FOR EVERY AUDIO MODEL FAMILY.**
  - **What the desktop will see:** a transcript is asked through llama-server's own `/v1/audio/transcriptions`
    (multipart, the audio as its `file`) instead of `/v1/chat/completions`, so each model family is asked in its own
    words. INSTRUCTION is empty by default (the old default, "Perform ASR.", reads as empty). The AUD encoder picker leaves
    out a speech model's voice-copying encoder, a live-only encoder (Voxtral Realtime) is said, and VOICE, "Read replies
    aloud" and each reply's speaker button show only when the encoder's header says it can speak. Qwen3-ASR's leading
    `language X<asr_text>` tag is taken off a transcript.
  - **For the shell:** no new module, route, port, permission, folder or network destination; the launch line is
    unchanged. Signed files changed: `prompit_audio.ts`, `prompit_gguf.ts`, `prompit_api.ts`, `prompit_ui_profiles.js`,
    `prompit_ui_chat.js`, `prompit_ui_composer.js`, `index.html`, so the manifest needs re-signing (`PROMPIT_MANUAL.md`
    and `DESKTOP_CONTRACT.md` are not in it).
  - **Not verified** with a real audio model of any family, on Windows, or inside the desktop app (tests use a stand-in
    llama-server).
- **Next version (cloud thread "Scope EMB support for all model families", not merged): EMB FOR EVERY EMBEDDING FAMILY.**
  - **What the desktop will see:** under EMB, the chosen model's family is named (or PROMPIT says it knows no prompts for
    it). Questions and passages get that family's words: Qwen3-Embedding, Nomic Embed, E5, BGE v1.5, mxbai, Snowflake
    Arctic v2 and LFM2.5-Embedding, as EmbeddingGemma did before. A model that reads less than the CONTEXT setting (512
    tokens for BGE v1.5, E5, mxbai, LFM2.5) is started with its own limit and its passages hold fewer lines. The model
    picker shows the width the model answers with. A `.gguf` of an embedding-only architecture whose header names no
    pooling is named under EMB instead of being silently left out. `/api/embed/status` gains `family`, `held_ctx` and
    `no_pooling`.
  - **For the shell:** no new module, route, port, permission, folder or network destination; the launch line is
    unchanged. Signed files changed: `prompit_embed.ts`, `prompit_gguf.ts`, `prompit_api.ts`, `prompit_ui_profiles.js`,
    `index.html`, so the manifest needs re-signing.
  - **Not verified** with any real embedding model (huggingface.co is blocked in the cloud), on Windows, or inside the
    desktop app.
- **Next version (cloud thread "Stop no-change Pump runs using rollback points", not merged): A PUMP RUN THAT CHANGES NOTHING REUSES THE NEWEST ROLLBACK POINT.**
  - **What the desktop will see:** nothing. When the project is byte for byte the newest point (same files, same fenced files, nothing skipped
    or incomplete), a Pump run reuses that point instead of adding one, so runs that change nothing no longer push older points (a Prop's
    `before task #N`, the operator's own) out of the 40 kept. The run output says `● rollback point reused` and the audit `REUSED`, with the id.
  - **For the shell:** no shell change: no new module, route, port, permission, folder, setting or network destination, the launch line unchanged.
    Signed file changed: `prompit_run.ts`, so the manifest needs re-signing.
  - **Not verified** on Windows or inside the desktop app (cloud Linux only).
- **v12.92 MERGED and re-signed 3 November 2026:** PRs #37 (DCN families), #38 (IMG Step 1), #39 (AUD families, `/v1/audio/transcriptions`), #40 (EMB families), #41 (a Pump run that changes nothing reuses the newest rollback point), #42 (long names in the file tree).
  **114 signed files**, key d7b6; suite 1,860 / 0 / 27 on a gate copy (first run 1,859 / 1: the known real-Chrome render timeout, alone 5 of 5), courier 281 / 0. **For the shell:** no shell change: no new module, route, port, permission, folder or network destination, the launch line unchanged. The courier did not change. **Real AUD, DCN and EMB answered on the Linux VM (b11977); not verified:** Windows, the desktop window, a family other than the models already in use (register §4.6gg).
- **Desktop 0.2.69 BUILT 3 November 2026**, from the signed v12.92 main, no shell change. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first (`<backup-folder>`).
  `PROMPIT_0.2.69_x64-setup.exe` (33,116,444 bytes, sha b1fcf00f...) and `PROMPIT_0.2.69_amd64.deb` (45,760,746 bytes, sha 5b1729e0...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`. Not installed and not started yet.
- **Desktop 0.2.69 installed on the Windows VM, 3 November 2026** (scripts `archive/v1292-desktop/*0269*`): before: uptime 4 min, RDP Active, the courier only, v12.91, C: 5.84 GB free; installer hash equal b1fcf00f; the 11 rows that had to change read False before (the 10 new ones and v12.77's AUD row, re-aimed at `audioTranscriptionForm`, since PR #39 removed `audioRequestBody`).
  Installer exit 0 in 8 s, manifest 6e681c39 = the build's, verify OK 114, Deno 2.9.8, all 354 marker rows true, courier Running on the app's deno, report 4 s old. Courier code unchanged, so no UPDATE CODE. The app itself was not started, so nothing of v12.92 has run on the VM: this proves the files landed, not how they behave. My scripts, the one-off task and the installer were removed afterwards, as the operator wishes after each install.
- **Next version (cloud thread "Scope DCN as default router for Prop tasks", not merged): PROP ROUTES BY DEFAULT, PUMP UNCHANGED.**
  - **What the desktop will see:** DCN's one routing tick becomes two. "... in Pump" keeps its saved value (off until ticked).
    "... in Prop" is on by default, so a Prop task is asked about once a decision model is chosen; with none chosen, nothing is
    asked or audited. Each tick is audited when it turns (`decision-settings`).
  - **For the shell:** no new module, route, port, permission or network destination. `prompit_decision.ts`, `prompit_run.ts`,
    `prompit_api.ts`, `index.html` and `prompit_ui_profiles.js` change, so the manifest needs re-signing.
  - **Not verified:** inside the desktop app, on Windows, or with a real decision model.
- **Next version (cloud thread "Scope key rotation for users", not merged): THE SEALING KEY CAN BE REPLACED OR RE-TRUSTED.**
  - **What the desktop will see:** DEPLOY's Sealing key row reads amber when `%APPDATA%\PROMPIT\seal\prompit_seal.key` is missing or is not
    the pinned key, and offers **replace key** and **trust this key**. Each lists the seals made with the old key; nothing is re-sealed by itself.
  - **For the shell:** two new POST routes under the same token, Host and Origin checks (`/api/deploy/seal-key/replace`,
    `/api/deploy/seal-key/trust`); no new module, port, permission, folder or network destination, the launch line unchanged. The shell must
    still not override `APPDATA`. Signed files changed: `prompit_sign.ts`, `prompit_deploy.ts`, `prompit_http.ts`, `prompit_ui_workspace.js`,
    `prompit_ui_docs.js`, so the manifest needs re-signing.
  - **Not verified** on Windows or inside the desktop app (cloud Linux only).
- **Next version (cloud thread "Steam Deck", not merged): AMD MEMORY ON LINUX, AND A QUESTION BEFORE A LOAD THAT COULD FREEZE SHARED MEMORY.**
  - **What the desktop will see:** nothing new on Windows or with NVIDIA. On Linux with an AMD card the fit line has a figure. On a chip with
    1 GiB of VRAM or less (shared memory, as on the Steam Deck), START and RESTART can answer 409 `needs_yes`, and the page asks
    **Load it anyway?** before loading.
  - **For the shell:** no new module, route, port, permission, folder or network destination, the launch line unchanged; `cat` reads `/sys`
    as it already reads `/proc/meminfo`. Signed files changed: `prompit_engine.ts`, `prompit_api.ts`, `prompit_doctor.ts`,
    `prompit_imagegen.ts`, `prompit_ui_engine.js`, so the manifest needs re-signing.
  - **Not verified** on a Steam Deck, on Windows or inside the desktop app (cloud Linux, with the Deck's figures in a stand-in `/sys`).
- **Next version (cloud thread "Fix lost messages when a page connects", not merged): CONNECT-TIME MESSAGES ARRIVE.**
  - **What the desktop will see:** what the server sends a page as its socket connects (`LLAMA_STATUS`, `IMAGE_STATUS`,
    `AUDIO_STATUS`, `EMBED_STATUS`, `RUNS_ACTIVE`, the read-only `NOTICE`, `TERM_LIST` when terminals exist, and the port
    warning as `LLAMA_LOG`) is sent once the socket is open. Before, it was sent while the socket was still connecting and
    dropped, so none of it reached a page. The port warning is cleared only once it has really been sent. An `ABORT` that
    finds no run (none in the session, no operator loop for the project) is answered with `RUNS_ACTIVE` carrying the tab's
    `tab_id`; the page ends that tab if it shows a Pump whose folder is not named. `RUNS_ACTIVE` without `tab_id` is unchanged.
  - **For the shell:** no new module, route, port, permission or network destination; the launch line is unchanged. Signed
    files changed: `prompit_http.ts`, `prompit_ui_wire.js`, so the manifest needs re-signing.
  - **Not verified** on Windows, inside the desktop app, or with a real reconnect during a real Pump run.
- **Next version (cloud thread "Steam Deck", not merged): AUD'S SECOND PORT, AND WHY RENDERS ARE OFF.**
  - **What the desktop will see:** when another program holds 8081, the audio model starts on 8084 instead (one Deck has
    something on `*:8081` that survives a restart). With both held, AUD is refused as before. On Linux without Chrome at
    `/opt/google/chrome`, the render message now says renders are off because of where Chrome must live, and that
    everything else works. The path is not loosened.
  - **For the shell: the launch line changes.** `--allow-net` gains `127.0.0.1:8084`, in `prompit.bat` and `prompit.sh`
    alike (§3 and the Linux contract). Copied from `prompit.bat` at build time, the shell picks it up; `prepare_test.ts` pins
    the launch lines and needs 8084 added. Without it, AUD's fallback is refused in the desktop app. No new module, route,
    folder or network destination. 8084 is reserved like 8081-8083: **ENGINE PORT** may not be 8084, and `--port` refuses
    a value that puts the app or its previews on it, so the first block clear of every engine port is 8085 and up (8000
    still works). The desktop's own port rule in `prepare.ts` needs 8084 too.
  - **Shared memory on the Deck:** `cat` also reads `/sys/module/ttm/parameters/pages_limit` beside the memory counters;
    the shared part (GTT) is counted no larger than it, and a picture is judged against the shared part alone. Under
    **IMAGE** a "too much" size shows **ALLOW THIS SIZE**. No new route, port or permission for this.
  - **Not verified** on the Deck, on Windows, or inside the desktop app.
- **v12.93 MERGED and re-signed 4 November 2026:** PRs #43 (connectors guide), #44 (key docs), #45 (Prop asks the decision model by default), #46 (the sealing key can be replaced), #47 and #49 (Steam Deck 1 to 6), #48 (connect-time socket messages arrive), and five review fixes (a shared-memory margin ahead of Windows' reserve in `judgeFit`; a declined START leaves the engine's settings as they were; a seal's command to paste refuses a path a shell would act on; the image size refusal's words; Prop's routing audited when the first decision model is chosen).
  **114 signed files**, key d7b6; suite 1,893 / 0 / 28 on a gate copy, courier 281 / 0. **For the shell:** one change: `prepare.ts`'s port rule and its tests know 8084 (the launch line is read from `prompit.bat`, so it carries 8084 by itself). No new module, route, permission or folder. The courier's code did not change. **Not verified:** a real Deck, a real reconnect on Windows, the desktop window (register §4.6gh).
- **Desktop 0.2.70 BUILT 4 November 2026**, from the signed v12.93 main. **Shell change:** `prepare.ts`'s port rule knows 8084; the launch line lists 8080 to 8084. Main's `dist/` rebuilt and signed (48 files), the Linux archive from it (57 files); the previous ones backed up first (`<backup-folder>`).
  `PROMPIT_0.2.70_x64-setup.exe` (33,129,693 bytes, sha 9c999557...) and `PROMPIT_0.2.70_amd64.deb` (45,775,486 bytes, sha 2ac117bc...), both `PROMPIT_DESKTOP_UNRELEASABLE=1`. Not installed and not started yet.
- **Desktop 0.2.70 installed on the Windows VM, 4 November 2026** (scripts `archive/v1293-desktop/*0270*`): before: RDP Active, the courier only, v12.92, C: 5.89 GB free; installer hash equal 9c999557; the 10 new rows read False before. Installer exit 0 in 9 s, manifest a6329d27 = the build's, verify OK 114, Deno 2.9.8, all 364 marker rows true, courier Running on the app's deno, report 2 s old. Courier code unchanged, so no UPDATE CODE.
- **Run on the VM the same day, real, in a visible Chrome** (`archive/v1293-desktop/vmtest/`, logs `out-first.txt`, `out-b.txt`): a byte copy of the installed app (verify OK 114), started with prompit.bat's own deno line at Medium integrity, driven through the page's own functions, with the real llama-server (Gemma 26B at 16k) and LFM3-Audio on the CPU.
  - **AUD's second port:** 8081 free, the audio model on 8081, the WAV word for word; 8081 held by another program, on 8084, word for word (so `portHeld` on Windows tells a held port, and the launch line's 8084 is enough); both held, HTTP 400 in plain words.
  - **Connect-time messages:** `LLAMA_STATUS`, `IMAGE_STATUS`, `AUDIO_STATUS`, `EMBED_STATUS` and `RUNS_ACTIVE` in Chrome's own socket frames on a fresh page; no line added to the page.
  - **A real Pump with the socket closed mid-run** (`ws.close()` from the page, so a clean close, not a cable pulled): back at once, "reconnected. The Pump is still running", then its events and DONE reached the tab. Held down until the run ended: "reconnected. The Pump ended while the connection was down, so its last message did not arrive", tab stopped, phase stopped. HALT with no run behind the tab (the stuck state set by hand; the server's answer real): "HALT: the Pump had already ended". A page reload mid-run: the tab came back running, and stopped when the run ended.
  - **Two rig faults on the way, neither PROMPIT's:** the long task took the model 15 min, so the first offline check was void (the page rightly said the run was still going), and my HALT then stopped that live run. Run again with a short task, both passed. A Pump's run kept working normally for 15 min with no page.
  - **Not covered:** a real network failure, the desktop window itself (Chrome, not WebView2), Prop's default routing on a real decision model, anything on a Deck. My test folder, the one-off tasks, the scripts and the installer were removed afterwards.
- **v12.93 on a Steam Deck, 4 November 2026** (the operator's "Go ahead, keep deck awake"; `archive/v1293-desktop/decktest/`, logs `out.txt`, `out-b.txt`): the signed Linux archive (48 files, verify OK) started by its own `prompit.sh` from `~/prompit-deck/prompit` (the v12.92 folder kept beside it), in a visible Chrome, Vulkan b11977.
  - **Worked, real:** PROMPIT reads the card as shared, free 8,859 MiB = the kernel's sum capped by the TTM limit. Qwen Q5_K_M at 16k loaded with no question (estimate 6,656, took 6,982 MiB) and a real Pump finished. AUD on the Deck's really-held 8081: moved to 8084, word for word, 8 s. Gemma 12B at 64k: the page's dialog before any load, nothing loaded while it asked, CANCEL left nothing running and the settings as they were (the review's fix). 1024x1024 judged too much and a Prop's task refused in under a second with no sd-cli. A Prop on Pictures made 512x512 through PROMPIT's own path in 621 s, peak GTT 5,307 MiB (`images/task-2.jpg`, a real JPEG of a fox; my rig looked for a .png and logged a FAIL, which is the rig's).
  - **FAILED, real, not fixed:** **the load that froze this Deck is not asked about.** Gemma 12B + Q8 MTP at 16k: estimate 8,257 of 8,861 MiB, "fits", no question; it froze at 9,175 MiB (GTT 8,241, past the 8,192 TTM limit). Estimates ran low wherever a figure can be compared; absolute figures from the older runs include the desktop and a GPU Chrome, so only 6,656 against 6,982 is a clean difference. And 64k, which froze until a forced restart, reads only "tight". The margins (`SHARED_*_MARGIN_MIB`) came from absolute measured figures and are compared with llama.cpp's lower estimate.
  - **Also:** 768x768 and above read too much on an extrapolated line, none measured. No line about renders being off in the server's log; the words were not seen in this run.
- **An AppImage of the shell, built and run on a Steam Deck, 4 November 2026** (the operator: "As long as AppImage is safe and secure, doesn't violate any sandbox or monitoring or doesn't add/ adds minimal dependency, you can use it"; `archive/v1293-desktop/appimage/`). `PROMPIT_0.2.70_amd64.AppImage`, 139,274,744 bytes, sha 24da221d..., `PROMPIT_DESKTOP_UNRELEASABLE=1`, built on the Linux VM by `npm run`'s `scripts/linux.ts appimage`. The `.deb`'s targets are unchanged; an AppImage is built only by that step.
  - **For the shell:** `src-tauri/src/appimage_env.rs` (new, Linux only): in an AppImage (APPIMAGE and APPDIR both set; otherwise nothing changes) the server and xdg-open do not inherit AppRun's environment. Measured before it: LD_LIBRARY_PATH, PATH, PYTHONHOME, PYTHONPATH, PERLLIB, QT_PLUGIN_PATH, GTK_*, GST_*, GIO_*, XDG_DATA_DIRS all pointing into the mount reached the server and everything it starts. Four tests, three seen to fail when broken. `scripts/check_appdir.ts` (new): linuxdeploy rewrites every ELF file in an AppDir, deno included; the shell's own hash check refused that build with a dialog (the check worked), so the original deno goes back and every file is checked against the build's list before packing (each build: 1 problem named, deno; then 0). `tauri.linux.conf.json`: `bundleMediaFramework`. `scripts/linux.ts`: the step, and patchelf taken from linuxdeploy itself (no sudo on the VM).
  - **Real, on the Deck, through PROMPIT's API and socket with the real Vulkan engine:** the app window opens and draws under the custom title bar; PROMPIT laid out in `~/.local/share/PROMPIT`, signed start, verify OK 48; no variable of the AppImage in the server, a terminal or llama-server; no library from the mount in llama-server's maps; the token not in a terminal; "sandbox verified ... second wall on (bubblewrap namespace ...)", model scripts in a systemd scope with its memory limit; a real Pump finished in 180 s.
  - **Dependencies:** on the Deck none new (bwrap, FUSE, systemd-run were there). Build time only, in the VM's `~/.cache/tauri`: AppRun (tauri-apps/binary-releases), linuxdeploy, linuxdeploy-plugin-gtk and -gstreamer (tauri-apps), linuxdeploy-plugin-appimage (linuxdeploy's "continuous", unpinned). Sha256 prefixes as downloaded: f30140a4, 20eebde3, 7804c9ee, c107b49d, 49d6a171. **Before any public release:** pin these; list the bundled WebKitGTK, GTK and GStreamer in `THIRD_PARTY_NOTICES.md`, with their sources under the LGPL; rebuild each release, because the AppImage's WebKit, which also shows model-written previews, gets no fixes otherwise (the `.deb` takes the system's).
  - **Not verified:** read-aloud, video playback and the microphone in the bundled WebKit and GStreamer, xterm and Promport in that window by hand, an update from one AppImage to the next, any other distribution, the AppImage on the Linux VM. Renders stay off on the Deck (no Chrome at /opt/google/chrome), as before, and it says so. No menu entry: it runs from the file.
- **The AppImage pinned on a Steam Deck, 4 November 2026** (Deck only; nothing in the shell or the build). That panel has no task manager; its pins are `org.kde.plasma.icon` widgets, and `desktop:/` means `~/Desktop`. So: an entry in `~/.local/share/applications/prompit-appimage.desktop` with the icon named by its file path (by name it drew a blank page) and a widget whose url is that file. A window never groups under such a pin. An AppImage has no menu entry of its own: any future one needs this done on the machine, or a proper install step.
- **v12.94, built 4 November 2026 (register §4.6gi):** for the shell, nothing new to do: no new module, route, permission, port or folder that ships. `.prompit_engine_config` joins the never-ship list. `POST` RESTART may now answer 409 with the question BEFORE it stops the engine (the page's own dialog handles it, as START's does). DCN at 0 layers starts with `--device none`, so it needs no graphics device. Desktop 0.2.71 carries these and the AppImage's shell change above; its `.deb` and setup.exe take the same shell source, whose environment rule does nothing outside an AppImage.
- **v12.94 MERGED and re-signed 4 November 2026** on "merge,  re-sign, rebuild": **114 signed files**, key d7b6; suite 1,902 / 0 / 28 on a gate copy, courier 281 / 0. The courier's code did not change. **Not verified:** the Linux suite on the Linux VM, these fixes on Windows for real (register §4.6gi).
- **Desktop 0.2.71 and the AppImage, built from the signed v12.94, 4 November 2026** (the operator's "merge,  re-sign, rebuild"; `archive/v1294-desktop/`). setup.exe 33,134,687 sha 678695ab, .deb 45,774,154 sha bc75876a, AppImage 139,274,744 sha 9bbe5827, manifest 1a2a54b7; all three `PROMPIT_DESKTOP_UNRELEASABLE=1`. The first numbered build with `appimage_env.rs` and `check_appdir.ts`; desktop tests 34 passed, 0 failed, 1 ignored on Windows (`appimage_env.rs`'s own tests are Linux only and were not re-run here). check_appdir again named deno once, then 0 problems. None installed on the Windows VM or the Linux VM.
  - **Real, on the Deck, the AppImage replacing 0.2.70 (`deck-094.py`, `deck-094-out.txt`):** v12.94, integrity ok, key d7b6; laid-out folder verifies 48; nothing of the AppImage in the server's environment; the nine engine settings came through the update unchanged, which is the first update from one AppImage to the next. Through `/api/llama/fit`, nothing loaded: Gemma 12B + Q8 MTP at 16k too much with no lower CTX offered; 64k too much, offers 21,504; 32k tight, offers 22,528; Qwen 16k no question. DCN really loaded: `--device none`, GTT 390 -> 390 MiB (3,243 more on 0.2.70). Stopped: no engine left. The pin now names 0.2.71; 0.2.70's file kept beside it.
  - **Not verified in this build:** a routed picture from start to end in the app (real on the scratch copy of the same source, 628 s), START and RESTART's refusal in the app (real on the scratch copy), the pin's click, read-aloud, video and the microphone in the bundled WebKit.
- **0.2.71's AppImage tested whole on the Deck, 4 November 2026** (the operator's "can you test the latest deck?"; `archive/v1294-desktop/deck-test/`, log `result/out.txt`). Started by the path in the pin's own entry, through its API and socket, with no hand on DCN. A Pump wrote working code in 441 s (checked from outside; PROMPIT calls it done_unverified, no finish line to check it); memory peak 6,833 MiB. EMB's first hit by meaning right, 0 s after an 8 s index. AUD: a recording's words in 7 s, on 8084; read aloud in 5 s and heard back exact. A Prop's picture task with no profile: DCN 94% to the image model, unloaded itself, 512x512 made in 685 s, peak 5,714 MiB. The next task: DCN back, three engines up, routed to text, note.txt written, 120 s, peak 6,838 MiB. START on Gemma 12B at 32k: 409, nothing up, nothing saved. RESTART on it over Qwen 16k: 409, same engine process, still running. A terminal holds nothing of the AppImage and not the token. The engines' settings equal at the end, hottest 82 C, the watcher never fired. **Not tested:** the pin's click itself, video (no model on the Deck), the microphone, listening to read-aloud through the window's WebKit, Gemma + Q8's START (only asked of `/api/llama/fit`, on the operator's rule, and the same refusal path).
- **v12.94 on the Linux VM, 4 November 2026** (the operator's "Done. Proceed with Ubuntu"; `archive/v1294-desktop/ubuntu/`). Their commit 1ce2ba6. Suite on a byte copy of main, verify OK 114: **1,915 / 0 / 15**, courier **281 / 0**, Deno 2.9.8, bwrap, Chrome. The signed Linux release (48 files, the PROMPIT a .deb carries) by its own `prompit.sh --no-open`, its own state, with b11977 CUDA on a 20 GB NVIDIA card and sd-cli on Vulkan: v12.94, integrity ok; Qwen 9B at 32k 7,012 of 20,042 MiB, fits, no question, nothing of shared memory; DCN `--device none` on a CUDA build, no card process, card 14 -> 17 MiB, up in 10 s; RESTART asked nothing and made a new engine process; Pump in 52 s, working code checked from outside, "sandbox verified ... second wall on"; EMB's first hit by meaning right; AUD read aloud and heard back exact, on 8081; a Prop's picture task routed, DCN not unloaded (shared memory only), 512x512 in 78 s, card peak 5,863 MiB; the next task routed to text, note.txt right, 45 s; lowest available memory 8,558 MiB; the watcher never fired. **Not run:** the .deb (0.2.70 is what is installed; sudo is the operator's), a window, video, the escape battery (no sandbox file changed), a real NVIDIA + AMD machine. My scratch removed; the operator's settings and courier not touched.
- **Desktop 0.2.71 on the Windows VM and the PC, 4 November 2026** (the operator's "Update Windows VM and install the desktop on this PC as well"; `archive/v1294-desktop/windows/`, `make-install-0271.cjs`). **VM:** installer hash equal 678695ab, one-off /IT task, exit 0 in 10 s; manifest 1a2a54b7 = main's; verify OK 114; deno 2.9.8 hash 92439780; courier running, report 3 s old; 373 markers true (the 10 new ones False before), my files cleaned off. **PC:** a first install, `/S`, exit 0, in %LOCALAPPDATA%\PROMPIT, verify OK 114, manifest = main's, never started by me; Windows refused a script's taskbar pin (the `taskbarpin` verb does nothing), so the operator pinned it.
  - **Real on the VM (a byte copy of the installed files, prompit.bat's own line, medium integrity, its own state, CUDA, Gemma 26B at 16k):** fit 14,744 of 19,941 MiB, no question; DCN `ready`, card 375 -> 375 MiB; RESTART made a new engine; Pump 44 s, working code checked from outside, "sandbox verified" (Job Object, LOW integrity scripts); EMB first hit right; AUD read aloud 43 s, heard back exact; DCN 93% to the image model; a picture on Pictures with no DCN beside it, 512x512, 105 s, card peak 12,176 MiB; the next task routed to text with DCN up, note.txt right, 88 s.
  - **Not finished: a routed picture with DCN loaded beside it, on this 10 GB VM.** My own watcher stopped it three times: offload on, 351 MB available; offload off, 489 MB (limit 500); limit 150, 149 MB with 13.4 GB of commit left. So PROMPIT did not fail; whether it finishes is unknown. The picture alone reaches 161 MB available at this size; DCN adds about 1.9 GB resident (measured on the Deck). `makeRoomForPicture` acts on shared memory only, so DCN stays loaded here. Offered, not built. On the operator's saved 1024x1024 at 50 steps it was not run.
  - **Also seen:** the VM's saved text model `Qwen3.8-27B-TurboFC...MTP-Q4_K_M.gguf` is not in the `C:\Models` listing.
- **v12.95, built 5 November 2026 (register §4.6gj):** for the shell, nothing new to do: no new module, route, permission, port or folder. `prompit_loop.ts` only: a lost closer no longer blinds Pump's loop checks. The courier's code did not change.
- **v12.95 MERGED and re-signed 5 November 2026** on "merge then build desktop, then update deck, this pc and VMs": **114 signed files**, key d7b6; suite 1,909 / 0 / 28 on a gate copy (first run 1,908 / 1, a real-Chrome render flake), courier 281 / 0. The courier's code did not change, so no UPDATE CODE.
- **Desktop 0.2.72 and the AppImage, built from the signed v12.95, 5 November 2026** (the operator's "merge then build desktop, then update deck, this pc and VMs"; `archive/v1295-desktop/`). No shell change. setup.exe 33,152,848 sha 687552eb, .deb 45,776,398 sha c32e7539, AppImage 139,274,744 sha b189e2a0, manifest 0bf80179; `PROMPIT_DESKTOP_UNRELEASABLE=1`, desktop tests 23, 15 and 34 passed.
  - **This PC:** installed, exit 0 in 6 s, manifest = main's, verify OK 114, Deno 2.9.8, the fix in `prompit_loop.ts`. The app itself was not started.
  - **Deck, the AppImage replacing 0.2.71 (kept beside it), the pin's Exec moved (`prompit-appimage.desktop.v0271` is the old entry), app left closed (`deck-095.py`, `deck-095-out.txt`):** v12.95, integrity ok, key d7b6; the laid-out folder verifies 48; nothing of the AppImage in the server's environment; Gemma + Q8 MTP 16k and Gemma 64k asked too_much; DCN --device none, GTT 160 -> 160 MiB; the nine engine settings came through the update. **Two FAIL lines, both the check's:** "the fix is in what runs" looked for the name `lostCloserOpener`, and the bundle is minified: the code is there as `function Lf`, with `r>3||o!==n`, in v12.95's bundle and not v12.94's (`bundle-probe.cjs`). "Gemma 32k" expected tight: the same 8,387 MiB estimate read against 8,750 free (8,577 at v12.94, with the desktop holding more), so it asks nothing; the verdict moves with the free figure, and `prompit_engine.ts` did not change in v12.95.
  - **Not done:** the Linux VM's .deb needs the operator's sudo; the Windows VM was off; scripts ready as `send-0272.sh`, 375 marker rows, one expected False (the old `prompit_shell.ts` row reads False where the file is gone). The Linux suite on v12.95 was not run. No real-engine run of the fix.
- **v12.96 (PR #51 + #52): RECOMMENDED LIBRARIES WITH A DOWNLOAD BUTTON.**
  - **What the desktop will see:** LIBRARY lists the shelf's files first, then RECOMMENDED: 19 libraries, each row its
    name, what it is for, its licence and a download arrow (an icon button). A press opens PROMPIT's own window saying
    which version will be fetched, from where and to where; nothing is fetched until its DOWNLOAD is pressed. Leaving LIBRARY with a downloaded file not yet sealed asks **Seal first?**.
  - **Two new files in the signed set (116):** `prompit_libcatalog.ts` (a server module, in `INTEGRITY_SERVER_MODULES`)
    and `prompit_libfetch.ts` (a child script, in `INTEGRITY_REQUIRED` beside `prompit_writer.ts`; it ships unbundled, in
    `prompit_package.ts`'s list). The shell's copy step takes the manifest's list, so both arrive without a change there.
  - **One new network destination, `registry.npmjs.org:443`**, approved by the operator on 4 November 2026 for this,
    reached ONLY by the child, only after that press. The server's own launch line does not change: its `--allow-net`
    stays loopback only. The child's line, built by the server: `deno run --no-prompt --no-npm --no-remote
    --allow-import=127.0.0.1:1 --allow-net=registry.npmjs.org:443 --allow-write=<the exact .part files>
    prompit_libfetch.ts …`, with stdin null, captured and capped output, and a time cap (60 s plus a second per 128 KB,
    at most 10 minutes). No read, run, env or ffi permission. Redirects are refused.
  - **Two new routes, behind the token:** GET `/api/library/catalog`, POST `/api/library/get`. Files go to the shelf
    folder (`.prompit_shelf` beside the server, as before), through `safeTarget`, never over an existing file.
  - **§6.5 still holds:** PROMPIT downloads no program. A library is a page script, served only after the operator seals it.
  - **Not verified** on Windows or inside the desktop app (WebView2, WebKitGTK). Downloads were run in the cloud against
    the real registry for all 19 libraries, through the cloud's HTTPS proxy.
- **v12.96 MERGED and re-signed 5 November 2026** on "New cloud merges. Re-sign, merge, build desktop for this pc and VMs": **116 signed files**, key d7b6; suite 1,924 / 0 / 28 on a gate copy, courier 281 / 0. The courier's code did not change, so no UPDATE CODE.
- **Desktop 0.2.73, built from the signed v12.96, 5 November 2026** (the operator's "build desktop for this pc and VMs. Update Deck later when the tests are done"; `archive/v1296-desktop/`). No shell change: the copy step takes the manifest's list, so both new files arrived (125 files, manifest 8c7bf2f8). setup.exe 33,169,297 sha 45653e28; `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests passed.
  - **This PC:** installed, exit 0 in 6 s, manifest = main's, verify OK 116, Deno 2.9.8. The app itself was not started.
  - **Windows VM:** installed by a one-off task in their session, exit 0; verify OK 116, 378 marker rows true plus the expected False (`prompit_shell.ts`); the courier task running on the new deno, its report 2 s old; my files cleaned. The app itself was not started there either.
  - **NOT built: the .deb and the AppImage.** Both are built on the Linux VM, which was off (`scp` timed out). `inputs/prompit-linux.tar.gz` is v12.96. Run `npm run build:linux` and `scripts/linux.ts appimage` from `build-desktop.sh` when it is on. The Deck waits for its bench, on the operator's word.
  - **Not verified:** LIBRARY's real download on Windows or in the desktop app (a download; asked of the operator, not done). The panel and the CLI tower were not opened in a browser.
- **v12.97, built 5 November 2026 (register §4.6gl):** for the shell, nothing new to do: no new module, route, permission, port or folder. The child's line gains `--no-config`. `/api/library/catalog` rows gain `other`. `courier/courier.ts` gains one alert's words, so UPDATE CODE after the merge.
- **v12.97 MERGED and re-signed 5 November 2026** on "merge": **116 signed files**, key d7b6; suite 1,929 / 0 / 28 on a gate copy, courier 281 / 0. The courier's code changed, so UPDATE CODE on each machine.
- **Desktop 0.2.74, built from the signed v12.97, 5 November 2026** (`archive/v1297-desktop/`). No shell change. setup.exe 33,165,931 sha 0adc8445, manifest 73590469; `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests passed.
  - **This PC:** installed, exit 0 in 5 s, manifest = main's, verify OK 116; the app not started.
  - **Windows VM:** the 8 new marker rows False before; installer exit 0, verify OK 116, 384 rows true plus the expected False (`prompit_shell.ts`), courier running on the new deno, its report 1 s old, my files cleaned; the app not started. **The courier's CODE there is still the old one until UPDATE CODE.**
  - **NOT built: the .deb and the AppImage;** the Linux VM was off. `inputs/prompit-linux.tar.gz` is v12.97. The Deck waits for its bench.
- **Linux VM, 5 November 2026, on "Ubuntu is up":** the .deb 45,788,608 bytes sha 6f14e7e3 and the AppImage 139,291,128 bytes sha a216bd44 built there (`archive/v1297-desktop/`). The operator installed the .deb and started the app; read back read-only: the bundle verifies OK at 49 files, carries v12.97. **The suite on a byte copy of the merged main (`ubuntu/out.txt`): 1,942 / 0 / 15, courier 281 / 0,** verify OK 116, bwrap and Chrome present; the copy removed. Disk there 97% (3.2 GB free). Not done: the Deck's AppImage (waits for its bench), UPDATE CODE there.
- **v12.98 (PR #53): UNBIASED STRATA, A SECOND TEXT ENGINE.**
  - **What the desktop will see:** PROVIDER gains **Unbiased Strata**. On Windows it is listed greyed out, "not supported
    on Windows yet (coming soon)", and cannot be picked. The engine paths sheet (now titled ENGINE PATHS) gains three
    fields: front end, engine and engine options. On Windows they are disabled, and the server refuses them there.
  - **API:** `/api/llama/status` gains `engine` ("llama" or "strata") and `strata` {frontend, engine, options, supported,
    available, problem}. `/api/llama/settings` accepts `strata_frontend`, `strata_engine` and `strata_options`. Settings
    gain the optional `engine: "strata"`. No new route, file, port or permission: Strata uses the engine port (8080).
  - **Stopping:** the server's shutdown (SIGINT, SIGTERM, unload) and END ORPHANED ENGINE also end Strata's engine,
    which is its front end's child. A shell that ends the server some other way should send SIGTERM, as now.
  - **For a Windows build later:** the engine's job object allows one process, and Strata's front end runs its engine as a
    child, so the job would have to change before Strata could run there.
  - **The shell pane and the crash words (v12.98, added at the merge):** `LLAMA_LOG` gains an optional `src: "strata"`, and its lines read `[strata]`. llama.cpp's carry no `src`, as before. The crash log, the `engine-crash` alert, the crash-cap error and the "has not answered" notice name Unbiased Strata when it is the engine.
  - **Verified on the Steam Deck through a browser, on a real build of the fork (6 November 2026):** the question before a load, the launch line, the key, STOP, END ORPHANED ENGINE, closing PROMPIT, the refusals, the ENGINE line and `[strata]`. A Pump reached the engine, and my 6-minute cap stopped it while the engine still read the opening prompt.
  - **Not verified** on Windows or inside the desktop app.
- **Desktop 0.2.75, built from the signed v12.98, 6 November 2026** (`archive/v1298-desktop/`). No shell change. setup.exe 33,179,310 bytes sha 71092b97, .deb 45,792,950 sha 214f2a28, AppImage 139,295,224 sha cf1d783d, manifest b8771fe2; `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 34 passed. The AppImage check named deno once (linuxdeploy rewrites it) and passed after the original went back, as on every build.
  - **This PC:** installed, exit 0 in 5 s, manifest = main's, verify OK 116; the app not started.
  - **Windows VM:** the 3 new marker rows False before; installer exit 0, verify OK 116, all 387 rows true (`prompit_shell.ts` False as expected), the courier on the new deno, its report 4 s old; my 8 files removed; the app not started.
  - **Steam Deck:** AppImage 0.2.75 in `~/prompit-deck/appimage/`, the pin's Exec moved to it; started as the pin starts it: v12.98 signed, verify OK 49, Unbiased Strata and `[strata]` in what runs, nothing of the AppImage in the server's environment, the freeze question as before, DCN out of graphics memory, the engines' settings unchanged; closed.
  - **Linux VM:** the .deb built there; installing it needs the operator's sudo. (The operator, 6 November 2026: the app there is already 12.98.)
- **v12.99: TWO ENGINE CHANGES ON AMD SHARED MEMORY (Steam Deck). No shell change, no new route, file, port or permission.**
  - **Unbiased Strata** starts with `AMD_OPT_FLUSH=0` in its environment, always (AMD's HIP runtime fences every GPU result; without it the Deck's
    answers were nonsense). Only AMD's runtime reads it.
  - **llama.cpp on a shared-memory chip** (the server reads `amd-shared`: an AMD chip with 1 GB of its own VRAM or less) is started with
    `--no-host --no-repack` when the build lists both, so the part of a model left to the CPU stays in ordinary RAM, not in the shared graphics
    memory the freeze comes from. With a build that lacks either, the freeze question counts that part. NVIDIA, a larger AMD card, Windows and
    macOS start exactly as before.
  - **Verified on the Steam Deck through a browser, an unsigned scratch copy of WR (6 November 2026):** both flags on the running line, what
    each load took under the figure judged, Strata's answers right and a Pump finished. **Not verified** inside the desktop app (AppImage).
- **Desktop 0.2.76, built from the signed v12.99, 6 November 2026** (`archive/v1299-desktop/`). No shell change. setup.exe 33,177,859 bytes sha 06009bb7, .deb 45,797,902 sha 934987c9, AppImage 139,299,320 sha 40cd79c4, manifest 374ede20; `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 34 passed. The AppImage check named deno once (linuxdeploy rewrites it) and passed after the original went back, as on every build.
  - **This PC:** installed, exit 0 in 6 s, v12.99, manifest = main's, verify OK 116, 388 marker rows true (`prompit_shell.ts` False as expected); the app not started.
  - **Steam Deck — correction, 6 November 2026:** the taskbar icon is a Plasma icon widget that launches its OWN copy of the launcher (`~/.local/share/plasma_icons/prompit-appimage (1).desktop`), not the menu entry, so from 0.2.71 to 0.2.76 every "pin moved" below moved only the menu entry and the taskbar kept starting **0.2.70 (v12.93)**, which laid v12.93 back over `~/.local/share/PROMPIT` when the operator used it (09:32). All three launcher files now name 0.2.76. A shell that installs a launcher on Linux should know a pinned widget keeps its own copy.
  - **Steam Deck:** AppImage 0.2.76 in `~/prompit-deck/appimage/`, the menu entry's Exec moved to it (and, after the correction above, the taskbar's copies); started as the menu entry starts it: v12.99 signed, verify OK 49, both v12.99 changes in what runs (the bundle is minified: `sharedHostArgs` is read by its body), nothing of the AppImage in the server's environment, the freeze questions as before, DCN out of graphics memory, the engines' settings unchanged; closed.
  - **Windows VM** (once it was on): v12.99's 3 new marker rows False before; installer hash equal; the courier paused and restarted by the one-off task; installer exit 0, v12.99, manifest 374ede20, verify OK 116, every marker row true (`prompit_shell.ts` False as expected), the courier on the app's new deno, its report 4 s old; my 8 files and the task removed; the app not started.
  - **Linux VM:** the .deb built there; installing it needs the operator's sudo.

- **v12.100: EVERY ACTION STAYS VISIBLE WHILE IT STREAMS, UNBIASED STRATA'S OWN SPEED, BROWSE FOR STRATA'S PATHS, AND PR #54 (narrow windows). No shell change, no new route, file, port or permission.**
  - **Two new socket events, page only**, on the run's existing frames (`tab_id`, `project`; a Prop's carry `butler`): `TOOL_DRAFT` `{name, target, chars, calls}` while a native tool call's arguments arrive (at once when the call or its target is new, then at most every 250 ms), and `TOOL_DRAFT` with a null payload when the request ends; `SPEED_LIVE` `{gen}` at most every 500 ms and `{gen, prompt, final: true}` when a reply ends, **sent only while Unbiased Strata is the running engine**. A request that ends inside a call adds a NOTICE and a `tool-call-cut` record line. Nothing in the shell reads either event.
  - **The request body** to Unbiased Strata gains `timings_per_token: true`; llama.cpp's is unchanged. After each Strata reply the shell pane gets one `LLAMA_LOG` line with `src: "strata"`: `speed: prompt ... · generation ... tokens/s`.
  - **The page:** the counter strip gains `GEN <n> tok/s` (`#speed-pill`, hidden until Strata sends a figure); Strata's front end and engine boxes gain Browse buttons (`#set-strata-front-browse`, `#set-strata-engine-browse`) through the existing `/api/fs/list`, greyed with their boxes where Strata is not supported (Windows).
  - **PR #54** changes layout only (`prompit.css`, `prompit_ui_propdesk.js`), so windows narrower than before no longer squeeze a name to one letter a line.
  - **A native call that cannot be carried out** (broken arguments, typically cut at the reply's length limit, or no PROMPIT tool) now also gets a step line on the existing `SHELL_OUTPUT` frame: `● a tool call was not run: ...; the model is told`.

- **Desktop 0.2.77, built from the signed v12.100, 6 November 2026** (`archive/v1300-desktop/`). No shell change. setup.exe 33,171,639 bytes sha cfa78039, .deb 45,803,110 sha dda19498, AppImage 139,303,416 sha 64ebaf6d, manifest 36738278; `PROMPIT_DESKTOP_UNRELEASABLE=1`; desktop tests 34 passed. The AppImage check named deno once (linuxdeploy rewrites it) and passed after the original went back, as on every build.
  - **This PC:** installed, exit 0 in 5 s, v12.100, manifest = main's, verify OK 116, 391 marker rows true (`prompit_shell.ts` False as expected); the app not started. The v12.80 row ("timings reset per request and summed per run") read False at first: it matched `addTimings(speed, finish.timings);` exactly, and v12.100 passes no figures for a cut request (`cut ? undefined : finish.timings`). Its pattern now takes both; the rule it marks still holds.
  - **Steam Deck:** AppImage 0.2.77 in `~/prompit-deck/appimage/`, all three launchers moved to it (the menu entry and the taskbar's two copies). Started as the menu entry starts it: v12.100 signed, verify OK 49, the v12.99 and v12.100 changes in what runs, nothing of the AppImage in the server's environment, DCN out of graphics memory, the engines' settings unchanged; closed.
    - **Three freeze-question rows failed against the check's expectations, and v12.100 is not the cause.** KV QUANT is on in the Deck's settings now, and the fit's probe passes `--cache-type-k q8_0 --cache-type-v q8_0` whenever it is (`fitMemoryArgs`). The 0.2.76 run's figures are the ones it gives with KV QUANT off. Every estimate is lower in proportion to its context: Qwen 16k 7,086 to 6,846 MiB, Gemma + Q8 MTP 16k 8,973 to 8,629 ("tight", not "too much"), Gemma 32k 8,387 to 7,931 (asks nothing), Gemma 64k 8,931 to 8,227 ("tight"). v12.100 does not touch the fit. Whether these loads are safe with KV QUANT on was not measured.
    - **The real Unbiased Strata run in the app** (`deck1300.ts`: your model, 16k, a Pump writing one file) stopped at START: Strata's model on shared memory asks the freeze question, and that yes is the operator's. Nothing loaded.
  - **Windows VM:** off; `send-0277.sh` is ready. **Linux VM:** the .deb built there; installing it needs the operator's sudo.
- **v12.101 (merged to main 7 November 2026 with PRs #55-#60, whose entries follow; 117 signed files, `courier/slack.ts` the new one; every courier needs UPDATE CODE): A STEP'S CLOCK FOLLOWS THE ENGINE'S SPEED, A CUT IS NAMED FOR WHAT CUT IT, A CUT NATIVE WRITE KEEPS ITS LINES, A LONG SHOWN BLOCK IS TOLD. No shell change, no new route, event, file, port or permission.**
  - **Only new words on existing frames.** New step lines on `SHELL_OUTPUT`: `● step N is still being written (about X tokens/s), so it gets more than 20 min: ...`, `● step N was cut off after M min: nothing had arrived for 2 min` (or `the longest a step may run`, or `the reply had gone past its allowance and the engine had not stopped it`), `● the reply was cut off by the step's clock after M min while writing <file>`, `● a N-line <lang> block was shown, not saved; the model is told how to save it`. New record kinds: `step-extended`, `shown-block`. The NOTICE for a reply that ended inside a native call now reads "Nothing is written half-way: if the step's clock cut it, its complete lines are kept and the rest is asked for, and the step lines say so." (was "None of it was written or run; ..."), and its `tool-call-cut` line ends "not run as it stood". A Pump or Prop step may now last up to 90 minutes while its reply is still arriving (was 20): a shell that watches for a run that went quiet must not take a long step for a hang.
  - **The same version, the operator's "Fix that"**: a ```` ```html: ```` block (any language word) with its path alone on the next line is written as ```` ```html:index.html ```` is (only as a new file), and ```` ```file: ```` with the path on the next line as ```` ```file ```` is. The page draws them as writes. In Pump and Prop the page draws every non-action code block as a *shown, not run* card in the step's action group (Pep unchanged), and a mode switch that keeps a folder on screen redraws its transcript. No new frame, record kind or route; the shell paints nothing of the chat.
  - Nothing in the shell reads any of these.

- **Slack connector, text only (6 November 2026, PR on `claude/project-thread-s6obg8`).** No change to the launch line, the token
  handoff or stopping (§3, §5).
  - **Courier:** one more file, `courier/slack.ts` (copied by **set up** and **update code**, signed under `courier/`, shipped by the
    packager), so every courier needs **update code** after the merge. One more host for the courier only, `slack.com:443`, while
    Slack is on. One more secret field in `courier.json`, `slack_bot_token`, typed through the same entry window as the others.
    PROMPIT's server still reaches nothing.
  - **The page:** one more window (`sl-modal` in `index.html`), no new page script file. One more route, `POST /api/deploy/slack`,
    behind the token like every `/api` route. Each Slack Prop gains `inbox/slack/`, fenced from the model like `inbox/telegram/`.
  - **The signed set grows** by `courier/slack.ts` (116 + 1 expected, before any other PR merged with it).
  - **Not verified:** a real Slack workspace, Windows, Linux outside the cloud, the desktop app.
- **Next version (cloud thread "Security vuln check", not merged): COM¹-COM³ AND LPT¹-LPT³ REFUSED AS DEVICE NAMES.**
  - **What the desktop will see:** on Windows, a path segment named COM¹, COM², COM³, LPT¹, LPT² or LPT³ (with or
    without an extension) is refused like COM1 or LPT1, by the server and by the sandbox worker, because Microsoft's
    naming-a-file page lists them as reserved device names. Nothing changes on Linux.
  - **For the shell:** no new module, route, port, permission, folder or network destination. Signed files changed:
    `prompit_paths.ts`, `prompit_writer.ts`, so the manifest needs re-signing.
  - **Not verified on Windows** (whether Deno would open a device by these names was not tried).
- **Next version: MORE OF THE PROMPT FROM THE ENGINE'S CACHE. No shell change, no new route, file, port or permission.**
  - **The launch line with SUBAGENTS on** (two slots, `--kv-unified`) adds `--no-cache-idle-slots` when the build lists it (b11945 and b11977
    do). One slot starts exactly as before.
  - **The status answer adds `cacheReuseOff`:** `"vision"` or `"model"` when the running engine said at load that it switched
    `--cache-reuse` off, else null. The page shows it on the line under the savers.
  - **Not verified** on Windows, with a real model, or inside the desktop app.
- **Next version: KEEP THINKING. No shell change, no new route, file, port or permission.**
  - **The status answer adds `keepThinking`** (the switch) **and `keepsThinking`** (the loaded template keeps earlier thinking, from
    llama.cpp's `/props` `chat_template_caps.supports_preserve_reasoning`). `POST /api/llama/tune` takes and answers `keep_thinking`.
  - **`prompit_state.json` may carry `keep_thinking`.** On, a Pump request's assistant turns may carry `reasoning_content`.
  - **Not verified** on Windows, with a real model, or inside the desktop app.

- **Desktop 0.2.78, built from the signed v12.101 (with PRs #55-#60), 7 November 2026** (`archive/v1301-desktop/`). No shell change. setup.exe 33,198,677 bytes sha 571cefbe, .deb 45,837,400 sha d3e1a74a, AppImage 139,327,992 sha cf53c2c8, manifest 84459561; `PROMPIT_DESKTOP_UNRELEASABLE=1` (THIRD_PARTY_NOTICES' Deno section). PROMPIT v12.101, 126 files from the signed source; the installer lays down 131; the AppImage lists 60 (59 at 0.2.77: `courier/slack.ts` is the new one). The desktop's own tests 34 passed, 0 failed.
  - **Installed 7 November 2026** on this PC (verify OK 117), the Windows VM (verify OK 117, from 0.2.76) and the Steam Deck (AppImage, all three launchers moved, every v12.99-v12.101 check passed; the three Gemma fit rows fail as on 0.2.77 because the Deck's KV QUANT is on). The app was not used for work on any of them. The Linux VM still runs 0.2.76: the .deb needs the operator's sudo.
  - **Every courier needs UPDATE CODE** after the update (PR #58 changed `courier/`, and added `courier/slack.ts`).

- **v12.102 (merged 7 November 2026, re-signed, 117 files): A HANDOFF REPLY THAT OPENS AN ACTION IS ASKED FOR ONCE MORE. No shell change, no new route, event, file, port or permission.**
  - The handoff request's words say nothing can be read or checked, and the one retry goes out on the same slice (the engine's cache still holds it). One more short request at most per handoff, only after an action-first reply with no note. A new audit kind, `handoff-retry`; the run card reads kinds and grades nothing new.
  - **Not verified** with a real model yet: proven by the suite and five breaks only.

- **Desktop 0.2.79, built from the signed v12.102, 7 November 2026** (`archive/v1302-desktop/`). No shell change. setup.exe 33,214,033 bytes sha d8c44a54, .deb 45,840,780 sha 9604f9e6, AppImage 139,327,992 sha 13c32f6b (it carries v12.102: read in its own prompit_server.js), manifest 0f5add2a; `PROMPIT_DESKTOP_UNRELEASABLE=1` (THIRD_PARTY_NOTICES' Deno section). PROMPIT v12.102, 126 files from the signed source; the installer lays down 131; the AppImage lists 60. The desktop's own tests 34 passed, 0 failed.
  - **Installed 7 November 2026** on this PC (verify OK 117, every marker row true, v12.102's four included) and the Steam Deck (AppImage, all three launchers moved, every v12.99-v12.102 check passed, verify 50, settings unchanged; two Gemma fit rows fail with the same estimates as on 0.2.78 because the Deck's KV QUANT is on). Then the Windows VM (verify OK 117, from 0.2.78, every marker row true) and the Linux VM (the operator's own `sudo apt install` of the .deb, its hash checked on the VM first; not read back after). The app was not used for work on any of them. No courier change, so no UPDATE CODE for this one (a courier not yet updated after 0.2.78 still needs it).

- **v12.103 (merged 8 November 2026 on "merge, re-sign, build deskop, update all vms and pc, except deck"; desktop 0.2.80, installed on this PC, the Windows VM and the Linux VM, not the Deck; built in WR on the operator’s 8 November 2026 "Fix that" and "plan for the GPU layers, FLS attn, decoding and implement them"): ON UNBIASED STRATA, KV QUANT AND DECODING FOLLOW, AND GPU LAYERS AND FLASH-ATTN ARE DIMMED. No shell change, no new route, event, file, port or permission.**
  - `strata-poly` is given `--kv q8_0` from KV QUANT (Qwen3.5/3.6 MoE models only; others keep f16 and a NOTICE says so) and its guessing from DECODING (Plain `--no-draft --lookup 0`, ngram-mod `--no-draft`, MTP its own layer or `--draft-model` for a head file; Draft model refused at START). `--kv`, `--no-draft` and `--draft-model` are now refused in Strata’s engine options, so **a saved Strata option line holding `--kv` (the Steam Deck app’s does) stops the next Strata START with a message until it is taken out**.
  - **API:** `/api/llama/models` entries gain `strata_q8` (true, false or null). A Strata `engine_loads` entry gains `strata_plan: true`, and its `kv` and `decoding` are then what the launch passed; older Strata entries show neither in RECENT LOADS. `runningKvQuant` is null for a Strata engine PROMPIT passes no KV format to.
  - **Page:** with a Strata folder open, GPU LAYERS and FLASH-ATTN wear the dim class (never disabled) and a line under GPU LAYERS says why. The ENGINE line and the chat’s settings log stop naming GPU layers and flash attention for Strata runs, and name its KV and decoding.
  - **Not verified** on a real Strata start yet: proven by the suite only.
  - **Desktop 0.2.80** (no shell change): setup.exe sha 64dcb2c6, .deb e8981103, AppImage dc5d7b49, manifest e4995e0b. The Deck stays on 0.2.79 until the operator says; before it moves, `--kv q8_0` comes out of its saved Strata options, or START refuses them.

- **v12.104 (merged 8 November 2026 on "Dflash merged and pulled. Check, re-sign, merge, build desktop update"; PR #61, built in a cloud session and merged on GitHub by the operator): DECODING'S DRAFT MODEL TAKES A DFLASH DRAFTER. No shell change, no new route, event, file, port or permission.**
  - A draft file whose own header says `general.architecture` `dflash` and whose tensor list holds no DSpark Markov head (`markov_w1.weight`) is a DFlash drafter: the launch line gains `--spec-type draft-dflash` and the main model's GPU layers on the draft (`--spec-draft-ngl`, or the first spelling the build lists), beside the draft-model flag and `--spec-draft-n-max 8` as before. START refuses it, before anything loads, on a build whose `--spec-type` list lacks `draft-dflash`, or when the two headers say it was made for another model (another width, or a target layer the model does not have). Any other draft file, a DSpark drafter included, is passed exactly as before.
  - **API:** `/api/llama/models` gains `dflash_drafters` (file names, by header); drafters leave `models`. An `engine_loads` entry gains `drafter: "dflash"`; its `decoding` stays `"draft"`.
  - **Page:** both draft pickers (the ENGINE panel and a profile) offer the drafters after the models; a line under DECODING names DFlash; RECENT LOADS and the ENGINE line say `draft (DFlash)`.
  - **Checked against the real files** on the Steam Deck (read-only, the PR's own reader): the Nemotron 3.5 Bolt E4B drafter is recognised (5 blocks, width 2560 = the model's, target layers 6-36 inside its 42), and llama.cpp b11977's `--help` lists `draft-dflash` and `--spec-draft-ngl`. **Not verified** with a real DFlash load yet, on any machine.
  - **Desktop 0.2.81, built from the signed v12.104, 8 November 2026** (`archive/v1304-desktop/`). No shell change. setup.exe 33,196,717 bytes sha c6521ea0, .deb 45,844,340 sha e5c188a1 (built on the Linux VM), AppImage 139,336,184 sha 231ca673 (its archive's server reads v12.104), manifest 4118a40a; `PROMPIT_DESKTOP_UNRELEASABLE=1` (THIRD_PARTY_NOTICES' Deno section). PROMPIT v12.104, 126 files from the signed source; the installer lays down 131; the AppImage lists 60. The desktop's own tests 34 passed, 0 failed. Main's dist/ rebuilt and re-signed (50 files; the old one is in the merge's backup). No courier change, so no UPDATE CODE.
  - **Installed 8-9 November 2026** on this PC (from 0.2.80, silent; the app and its deno not running, the two couriers left running from their own folders; verify OK 117, manifest 4118a40a, every marker row true, the seven v12.104 rows False before) and the Windows VM (from 0.2.80; installer hash checked there, the seven v12.104 rows False before; the courier task paused and its three processes stopped for the install, running again after, report 2 s old; verify OK 117, every marker row true; my 8 files and the one-off task removed, C: 6.27 GB free). The app was not used for work on either. **The Linux VM:** the .deb (hash e5c188a1, checked on the VM) waits for the operator's own `sudo apt install`; not read back (the VM was off afterwards). **The Steam Deck, 9 November 2026** (on "Update deck then run nemotron tests", from 0.2.79): the AppImage (hash 231ca673 checked there), all three launchers moved (backups `appimage/launchers-before-0281/`), and its saved Strata options' trailing `--kv q8_0` taken out first (one string replaced in place, backup `prompit_state.json.bak-20261109`, every other key equal; KV QUANT is on, so the Qwen MoE models keep q8_0), since v12.103's START refuses `--kv` there. `deck-104.py`: every check PASS, verify 50, the 9 engine settings equal, the real Nemotron drafter listed as a drafter and not a model; the two Gemma fit rows fail as on 0.2.79 because KV QUANT is on.

- **v12.105 (10 November 2026, on "Check, re-sign, merge, build desktop along with the Pro-Strata rename"; PRs #62-#67,
  built in cloud sessions and merged on GitHub by the operator, and the rename): THE STRATA ENGINE IS NAMED PRO-STRATA ON
  SCREEN. No new route, event, file, port or permission. The shell's build reads the app from `C:\path\to\prompit\prompit` (the
  repository entry below): `SOURCE` in `scripts/prepare.ts`, CLAUDE.md read from the repository's top beside it, and the
  paths in `scripts/linux.ts` and `scripts/prepare_test.ts`; nothing the shell does at run time changes.**
  - **The rename is display only.** The engine setting's heading, PROVIDER's entry, RECENT LOADS, the chat's notes and the
    log line's prefix say Pro-Strata where they said Unbiased Strata. The provider value and engine kind (`strata`), every
    `strata_*` setting, the `[strata]` shell mark, the record and alert kinds and the binaries' names (`unbiased-strata`,
    `strata-poly`) are unchanged, so a saved setup starts as before, and upstream UnbiasedStrata still runs from the same
    two paths. A test holds that line.
  - **Credits:** `ACKNOWLEDGEMENTS.md` gains a section for Pro-Strata and the line it comes from (Strata, PolyStrata,
    UnbiasedStrata, llama.cpp's server code); `THIRD_PARTY_NOTICES.md` lists it as not redistributed (MIT). PROMPIT ships
    none of it.
  - **PRs #62-#67 ride in this version:** the run card's grades (the entry below), the explainers (#63), the UI review fixes
    (#64: START with no provider picks llama.cpp and saves it for the folder; Pump's budget boxes take grouped numbers), the
    sandbox wording (#65), the repository layout (#66, the entry at the end) and seven unused files removed (#67; none signed).
  - **For the shell:** `prompit_engine.ts`, `prompit_chats.ts`, `prompit_stream.ts`, `prompit_config.ts`, the page files and
    the docs change, so the manifest is re-signed after the merge.
  - **Not verified** on Windows, with a real model, or inside the desktop app, except as the desktop entry says.
  - **Desktop 0.2.82, built from the signed v12.105, 10 November 2026** (`archive/v1305-desktop/`). Shell scripts only:
    `prepare.ts` (`SOURCE` = `C:\path\to\prompit\prompit`, new `CLAUDE_DIR` = `C:\path\to\prompit` for CLAUDE.md), `prepare_test.ts`
    (CLAUDE.md from `CLAUDE_DIR`), `linux.ts` (the files it stages and the manifest and launchers it compares, from
    `prompit/`; CLAUDE.md from the top), the README's packaging folder; Linux `SOURCE` (`~/prompit`) unchanged, since the VM
    builds from the signed release. setup.exe 33,215,544 bytes sha 4a076427, .deb 45,844,066 sha 857727a6 (built on the
    Linux VM; the release matched main's 49 shared signed files), AppImage 139,336,184 sha e1fdcc0e (its archive's server
    reads v12.105); `PROMPIT_DESKTOP_UNRELEASABLE=1` (THIRD_PARTY_NOTICES' Deno section). PROMPIT v12.105, 126 files from the
    signed source; the installer lays down 131; the AppImage lists 60. The desktop's own tests 34 passed, 0 failed, and the
    CLAUDE.md test read the real file. The packager now writes `C:\path\to\prompit\prompit\dist` (50 files, signed); main's old
    top-level `dist/` (v12.104's) is left where it was and backed up as `dist-old-top` in the merge's backup. No courier
    change, so no UPDATE CODE.
  - **Installed 10 November 2026** on this PC (from 0.2.81, silent; the app not running, the two couriers left running on
    the user's own deno; settings file unchanged; verify OK 117, every marker row true, the seven v12.105 rows False before)
    and the **Steam Deck** (from 0.2.81: the AppImage, hash e1fdcc0e checked there, all three launchers moved, backups
    `appimage/launchers-before-0282/applications|plasma_icons/`; `deck-105.py`: every check PASS, verify 50, the server and
    the page say Pro-Strata, the saved Strata paths still name the engine-ps build, the 12 engine settings (now with the
    `strata_*` keys) equal before and after; the two Gemma fit rows fail as on 0.2.81 because KV QUANT is on), and, on
    "update wiindows vm" once it was switched on, the **Windows VM** (from 0.2.81; installer hash checked there, the seven
    v12.105 rows False before; the courier task paused and its three processes stopped for the install, running again
    after, report 2 s old; verify OK 117, manifest 3c377cb7, every marker row true; my 8 files and the one-off task removed,
    C: 6.28 GB free). **Not the Linux VM's .deb** (installed there: 0.2.81; 0.2.82 waits for the operator's own
    `sudo apt install`).

- **Next version (now v12.105, above): THE RUN CARD'S GRADES ARE GONE. No shell change, no new route, event, file, port or permission.**
  - **What the desktop will see:** the green note under LOOP METRICS loses its `RUN CARD: …` line and its Outcome, Coherence,
    Continuation and Guidance lines; it is now three lines of figures (`Speed: …`, `Efficiency: …`, `Helpers: …`).
    `LOOP_DONE` keeps its `run_card` field name (still null when the run took no step) and carries those three lines.
  - **Gone:** the `run-card` audit line and a Prop task record's `card` (no route had sent it to the page since v12.69).
    Saved chats and records keep what they hold.
  - **For the shell:** no new module. `prompit_loop.ts`, `prompit_looptypes.ts`, `prompit_run.ts`, `prompit_propstore.ts`,
    `prompit_rules.ts`, `prompit_ui_propdesk.js`, `prompit_ui_wire.js`, `prompit_ui_projects.js`, `prompit.css` and `index.html`
    change, so the manifest needs re-signing after the merge.
  - **Not verified** on Windows, with a real model, or inside the desktop app.

- **The repository (9 November 2026; not a version, no signed or shipped file changed): THE APP MOVED INTO `prompit/`.**
  - **What moved:** every tracked file, unchanged, from the repository's top level into `prompit/`. The top level now holds
    only `prompit/`, `LICENSE.md` (a byte copy of `prompit/LICENSE.md`, so GitHub shows the licence), `.gitignore` and
    `.gitattributes`. Inside `prompit/` every file keeps its name and its neighbours, so the manifest, the launchers, the
    imports and `verify` work as before: `verify` in `prompit/` printed the same lines as in the old flat folder.
  - **`.gitignore`, two copies:** `prompit/.gitignore` is the old file byte for byte (and the same as WR's). The top-level one
    adds `!/prompit/`, because its `prompit` line (the compiled binary) would otherwise hide the whole folder.
  - **For the shell:** read PROMPIT's files from `C:\path\to\prompit\prompit`, not `C:\path\to\prompit`. Today that is
    `SOURCE` in `scripts/prepare.ts` and the `C:\path\to\prompit\...` paths in `scripts/linux.ts`; a Linux clone's app is at
    `~/prompit/prompit` if the clone is `~/prompit`. Nothing else in the shell changes, and nothing needs re-signing.
  - **WR stays flat.** Files copied from WR into the clone go into `C:\path\to\prompit\prompit`.
  - **Not verified** on Windows, in GitHub Desktop, or with a desktop build from the new folder.

- **v12.106 (10 November 2026, on "Resolve, then fetch new pull, merge, re-sign, build desktop, update all PCs/VMs"; PR #68, built in a cloud session and merged on GitHub by the operator): THE RESOURCES TAB. One new route, one new signed server module, no shell change, no new event, port or permission.**
  - **What the desktop will see:** a third tab in the right panel, **Resources**, between Shell and Review: power draw with
    what the figure covers, RAM and VRAM, GPU load and temperature, the clocks and, on a Steam Deck only, the energy the last
    task used. The saved `right_tab` may now be `resources`.
  - **New route:** `POST /api/meter` (token-gated like every `/api/` route; reads no body). The page calls it once a second
    and only while the tab is on screen. It answers `deck`, `warming`, `power` (`watts`, `peak`, `coverage`, `history` of 60,
    `parts`), `mem`, `gpu`, `clocks` and, on the Deck, `last`. A figure the machine did not give is `null`.
  - **Children the server may now run, only while the tab is open (or, on the Deck, while a task runs):** `cat` on fixed
    `/sys` and `/proc` paths (Linux), one `nvidia-smi --query-gpu=… -lms 1000` where a card has it, and on Windows one
    `powershell -NoProfile` running `Get-Counter -Continuous`, which exits by itself if the server's process is gone. All
    three are stopped about five seconds after the last ask and at shutdown. The launch lines already carry a plain
    `--allow-run`, so they do not change.
  - **A new signed server module:** `prompit_meter.ts` (in `INTEGRITY_SERVER_MODULES` and the packager's list). The signed
    set goes from 117 files to 118.
  - **For the shell:** nothing to build. `prompit_sign.ts`, `prompit_package.ts`, `prompit_http.ts`, `prompit_server.ts`,
    `prompit_run.ts`, `prompit_state.ts`, `prompit_ui_workspace.js`, `prompit_ui_init.js`, `prompit.css` and `index.html`
    change and `prompit_meter.ts` is new, so the manifest needs re-signing after the merge.
  - **Not verified** on Windows, on a Steam Deck, on any real graphics card, with a real model, or inside the desktop app.
    Tried only on a Linux machine with no graphics card, where power and VRAM read "not read". (At the merge: on the Steam
    Deck, see below.)
  - **Desktop 0.2.83, built from the signed v12.106, 10 November 2026** (`archive/v1306-desktop/`). No shell change.
    setup.exe 33,221,745 bytes sha d3723f61, .deb 45,857,200 sha 0e3605c6 (built on the Linux VM; the release matched
    main's 49 shared signed files), AppImage 139,344,376 sha 422c8182; `PROMPIT_DESKTOP_UNRELEASABLE=1`. PROMPIT v12.106, 127
    files from the signed source (118 signed); the installer lays down 132; the release bundle still signs 50 (the meter is
    inside the bundled server). The desktop's own tests 34 passed, 0 failed.
  - **Installed 10 November 2026** on this PC (from 0.2.82, silent; the app not running; settings file unchanged; verify OK
    118, every marker row true, the five v12.106 rows False before) and the **Steam Deck** (from 0.2.82; hash checked there,
    the three launchers moved, backups `appimage/launchers-before-0283/`; `deck-106.py`: every check PASS but the two Gemma
    fit rows that fail since KV QUANT went on; the 12 engine settings equal before and after). **The Resources tab's first
    real run, on the Deck:** `/api/meter` answered four times a second apart, the Deck recognised, power 2.18 W "APU only"
    (on the charger, so not the whole device; peak 12.32 W while the app started), RAM 2,351 of 14,798 MiB, VRAM 267 of
    1,024, shared 385 of 8,192, GPU busy 0 % at 48 C, clocks CPU 1,790 MHz and GPU 200 MHz (VRAM clock not read), and no
    reader left running 9 s after the last ask. Then, on "update windows and make sure I can commit cleanly after", the
    **Windows VM** (from 0.2.82; installer hash checked there, the five v12.106 rows False before; the courier task paused and
    its three processes stopped for the install, running again after, report 3 s old; verify OK 118, manifest fb0fc204,
    every marker row true; my 8 files and the one-off task removed, C: 6.29 GB free). The app was not started there, so the
    Resources tab was not read on Windows or on its NVIDIA card. **Not the Linux VM** (it has 0.2.82, installed by the
    operator; 0.2.83 waits for their `sudo apt install`).

- **v12.107 (10 November 2026, on "cloud session pulled. Re-sign then merge. Skip desktop for now."; PR #69, built in a cloud session and merged on GitHub by the operator): THE DISCORD ISSUE DESK. Two new routes, one new signed server module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** the DISCORD window offers a new read mode, **Issue desk**, with five number boxes
    (tickets a person a day, follow-ups a ticket, least account age in days, tickets a day, receipts a day) and three optional
    guide steps (Slowmode, who may post, verification level). The Prop desk gains an **ISSUES** view (`#btl-sw-issues`, its
    count `#btl-n-issues`, the list `#butler-issues`), shown only for a project an issue desk files into. `PROP_VIEWS` now
    holds `issues`, so a saved Prop view may be `issues`.
  - **New routes** (token-gated like every `/api/` route): `GET /api/issues?project=…` (read-only; in the test's GET-purity
    list) answers the desk's settings, today's courier counts and the tickets newest first, without the author's Discord ID.
    `POST /api/issues/aside` with `{project, n, aside}` sets a ticket aside or restores it (Origin-checked; 400 for a bad
    body, 404 for an unknown project or ticket, 409 when nothing changes).
  - **New files the server keeps:** `.prompit_loop/<project>/issues.json` (the tickets; anything set aside is deleted 7 days
    later). The courier's folder gains `issues-in/` and `issues-out/{approved,sent,failed}/`, both behind the model write
    wall (`COURIER_CONNECTOR_DIRS`) and emptied by RESET COURIER.
  - **New alert kinds:** `issues-on`, `issues-refused`, `issues-full`, `issues-cap`. New audit kinds: `issues-intake`,
    `issues-store`, `issues-desk`.
  - **No model call.** The only words posted are fixed: the receipt `PROMPIT: ticket T-<n> received.` and the courier's three
    notes. The courier posts a receipt only to a channel read as an issue desk.
  - **A new signed server module:** `prompit_issues.ts` (in `INTEGRITY_SERVER_MODULES` and the packager's list). The signed set
    goes from 118 files to 119.
  - **For the shell:** nothing to build. `courier/courier.ts` and `courier/discord.ts` change, so every machine running a
    courier needs UPDATE CODE: an older courier cannot read the `issues` mode and stops reading Discord. `prompit_deploy.ts`,
    `prompit_http.ts`, `prompit_package.ts`, `prompit_paths.ts`, `prompit_propdesk.ts`, `prompit_sign.ts`, `prompit_state.ts`,
    `prompit_ui_propdesk.js`, `prompit_ui_workspace.js`, `index.html` and the docs change and `prompit_issues.ts` is new, so the
    manifest needs re-signing after the merge.
  - **Not verified** on Windows, against the real Discord, or inside the desktop app. Tried on Linux against a stand-in
    Discord in the tests, and the page in a headless browser. The guide steps' Discord menu names come from 2026 third-party
    guides, not from Discord's own site.
  - **Desktop: not built for v12.107** (the operator, 10 November 2026: "Skip desktop for now"). Installed desktops stay at
    0.2.83 (v12.106); the issue desk reaches a desktop with the next build.
  - **Merged and re-signed, 10 November 2026:** the signed set is 119 (manifest sha 56f953ea); main's gates green (suite
    2051/0/30, courier 303/0). Every courier needs UPDATE CODE before an issue desk is set.

- **v12.108 (11 November 2026, on "pulled cloud merges. pull, check, re-sign,  merge, build desktop."; PR #70, built in a cloud session and merged on GitHub by the operator): THE ISSUE DESK'S SCREENSHOTS. Two new routes, no new module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** the DISCORD window's Issue desk box gains a **Screenshots** tick box (off by default)
    and **Pictures per ticket** (2, from 1 to 4), with the warnings as visible lines. Under a ticket or follow-up in
    **ISSUES**, one line per picture (its number, type and size) with an eye (**View**) and a bin (**Delete**), icon buttons named by `title` and `aria-label` since the icon
    buttons PR. **View** shows the picture in PROMPIT's own window (`#ask-pic`) from a blob address released when it closes;
    **Delete** asks once.
  - **New routes** (token-gated like every `/api/` route): `GET /api/issues/shot?project=&n=&sha=` serves one picture only
    when ticket `n` names it, after checking its hash and type again (`content-type` from the four image types,
    `cache-control: no-store`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'`).
    `POST /api/issues/shot/delete` with `{project, sha}` (Origin-checked; 400 for a bad sha, 404 when no ticket names it)
    removes it from every ticket of the desk and from the disk. `GET /api/issues` adds each ticket's and follow-up's
    `shots` (`sha`, `ext`, `bytes`) and `image_notes`, and `settings.screenshots` and `settings.shots_per_ticket`.
  - **New folder the server keeps:** `<courier>/issues-evidence/<sha256>.<ext>`, behind the model write wall
    (`COURIER_CONNECTOR_DIRS`) and left alone by RESET COURIER, since the store that names the pictures stays.
  - **No new host:** the courier reaches `cdn.discordapp.com` (already on its line for Images) while a desk's Screenshots
    switch is on; a courier started before needs a restart, as with Images. New alert kind: `issues-shots-on`.
  - **No model sees a picture.** PROMPIT refuses one whose header declares more than 40 million pixels, or a size it
    cannot read.
  - **For the shell:** nothing to build. `courier/courier.ts`, `courier/discord.ts` and `courier/images.ts` change, so every
    courier needs UPDATE CODE. `prompit_issues.ts`, `prompit_deploy.ts`, `prompit_http.ts`, `prompit_paths.ts`,
    `prompit_state.ts`, `prompit_ui_propdesk.js`, `prompit_ui_workspace.js` and the docs change, so the manifest needs
    re-signing after the merge.
  - **Not verified** on Windows, against the real Discord or its CDN, or inside the desktop app. Tried on Linux with a
    stand-in Discord and CDN in the tests, and the page in a headless browser.
- **v12.108 (11 November 2026, on "pulled cloud merges. pull, check, re-sign,  merge, build desktop."; PR #71, built in a cloud session and merged on GitHub by the operator): THE ISSUE DESK SORTS ITS TICKETS. One new route, no new module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** the DISCORD window's Issue desk box gains **People who make an issue HIGH** (3, from 2
    to 20) and **Within the last, in days** (30, from 1 to 365), and its help line now says the Prop's model labels the
    tickets. **ISSUES** shows the desk's settings and the last sorting turn's figures, then **URGENT**, **HIGH**, the other
    open **ISSUES** (each opening to its tickets with a show/hide button, `aria-expanded`), **HELD FOR YOU**, **WISHES** and
    **ALL TICKETS**, with a **create starter file** button while `issues/rules.md` is missing. Two new CSS rules,
    `.btl-src.iss-urgent` and `.btl-src.iss-high`, from the palette's variables.
  - **New route** (token-gated like every `/api/` route): `POST /api/issues/starter` with `{project}` (Origin-checked; body
    at most 4 KB; 404 for no such project) writes `<project>/issues/rules.md` only when nothing is there, answering
    `{ok, made}`. `GET /api/issues` adds `settings.high_reporters` and `settings.high_days`; `counts.unsorted`, `detail`,
    `other`, `questions`, `urgent_today`, `urgent_unpaged_today`; `issues` (open, by priority, with `reporters`,
    `reporters_recent` and their `tickets`); `urgent`, `held` and `wishes` (ticket numbers); `last_turn` (prompt and reused
    tokens); `components` (`file`, `count`, `why`); and each ticket's `sort`, `kind`, `issue`, `platform`, `version`,
    `security`, `urgent` and `held_why`.
  - **A new Prop task source:** `issues`, queued and run like `support` (a saved queue may hold one). Its model has no tools
    and never sees a picture. An image or video Prop refuses it.
  - **The wall:** in a desk's project no model writes, moves, copies or deletes under `issues/` unless an allow-write glob
    names the folder.
  - **New alert kind:** `issues-urgent` (at most 5 a desk a day). New audit kinds: `issues-sort`, `issues-starter`.
  - **For the shell:** nothing to build. `courier/courier.ts` changes (the new kind's words), so every courier needs
    UPDATE CODE. `prompit_issues.ts`, `prompit_run.ts`, `prompit_partner.ts`, `prompit_propdesk.ts`,
    `prompit_propstate.ts`, `prompit_http.ts`, `prompit_state.ts`, `prompit_ui_propdesk.js`, `prompit_ui_workspace.js`,
    `prompit.css` and the docs change, so the manifest needs re-signing after the merge.
  - **Not verified** on Windows, with a real model, against the real Discord, or inside the desktop app. Tried on Linux with
    scripted models in the tests, and the page in a headless browser.
- **v12.108 (11 November 2026, on "pulled cloud merges. pull, check, re-sign,  merge, build desktop."; PR #72, built in a cloud session and merged on GitHub by the operator): THE ISSUE DESK REPLIES, AND THE OPERATOR'S PRESSES. One new route, no new module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** the DISCORD window's Issue desk box gains **Questions go to** (a channel ID, optional).
    In **ISSUES**, an issue gains **pin**/**unpin**, **mark fixed** (asks for the version, in red), **merge into** (asks
    which, in red), **set aside** (asks once), **reopen** and **restore**; a ticket gains **split out**, **make issue**
    and **mark other** (asks once).
    A new **CLOSED** section lists issues fixed or set aside. No new CSS.
  - **New route** (token-gated like every `/api/` route): `POST /api/issues/act` with `{project, act, ...}` (Origin-checked;
    body at most 4 KB). `act` is `merge` (`n`, `into`), `split`, `make-issue` or `other` (`t`, a ticket), or `aside`,
    `restore`, `pin`, `unpin`, `fixed` (`version`) or `reopen` (`n`, an issue). 400 for a bad body, 404 for an unknown
    project, ticket or issue, 409 when the state does not allow it. Answers `{ok}`, with `issue` after split or make-issue
    and `post` after fixed.
  - `GET /api/issues` adds `settings.questions_to`; each issue's `pinned`, `fixed_in`, `closed_at` and `post` (its state);
    `closed` (issues fixed or set aside); and each ticket's `by_operator` and `note` (`kind`, `state`).
  - **New words the bot posts, all fixed, numbers only:** one outcome note a ticket (more detail, a known issue, fixed in
    a version, a question with the desk's question channel), and one post an issue the first time it is marked fixed.
    Filed in the courier's `issues-out/approved/` as `<message id>.note.json` and `post-<desk>-<n>.json`; the courier
    checks each against its fixed words, the desk's question channel and its daily cap, and sends each once.
  - **New retention:** an issue fixed or set aside is deleted with its tickets 30 days later.
  - **For the shell:** nothing to build. `courier/discord.ts` changes, so every courier needs UPDATE CODE: an older one
    leaves the notes and posts unsent in `approved/`. `prompit_issues.ts`, `prompit_http.ts`, `prompit_state.ts`,
    `prompit_deploy.ts`, `prompit_ui_propdesk.js`, `prompit_ui_workspace.js`, `prompit_ui_rail.js` (a text prompt may ask
    in red) and the docs change, so the manifest needs re-signing after the merge.
  - **Not verified** on Windows, with a real model, against the real Discord, or inside the desktop app. Tried on Linux with
    scripted models and a stand-in Discord in the tests, and the page in a headless browser.
- **v12.108 (11 November 2026, on "pulled cloud merges. pull, check, re-sign,  merge, build desktop."; PR #73, built in a cloud session and merged on GitHub by the operator): THE ISSUE DESK'S "NOT A SECURITY REPORT" PRESS. One new route, no new module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** in **ISSUES**, a flagged ticket (in URGENT, inside an issue and in ALL TICKETS) gains
    **not a security report**. It asks once, in red (**CLEAR THE FLAG**), names the ticket and says it cannot be undone.
    A cleared ticket shows a line saying so. No new CSS.
  - **New route** (token-gated like every `/api/` route): `POST /api/issues/not-security` with `{project, n}` (Origin-checked;
    body at most 4 KB). 400 for a bad body, 404 for an unknown project or ticket, 409 when the ticket is not flagged.
    Answers `{ok}`. `GET /api/issues` adds each cleared ticket's `cleared_at`.
  - **What changes:** a cleared ticket is never flagged again (the words, a sorting turn, a follow-up), and a word-for-word
    repeat of it is cleared too. An issue is URGENT only while a ticket in it that is not set aside is flagged. No alert, no
    post, no note.
  - **For the shell:** nothing to build, and no courier change. `prompit_issues.ts`, `prompit_http.ts`,
    `prompit_ui_propdesk.js` and the docs change, so the manifest needs re-signing after the merge.
  - **Not verified** on Windows, with a real model, against the real Discord, or inside the desktop app. Tried on Linux in the
    tests, and the page in a headless browser.
- **v12.108 (11 November 2026, on "pulled cloud merges. pull, check, re-sign,  merge, build desktop."; PR #74, built in a cloud session and merged on GitHub by the operator): THE ISSUE DESK'S DIGEST FOLDER. No new route, no new module, no shell change, no new event, port, host or permission.**
  - **What the desktop will see:** in **ISSUES**, one line under the desk's heading: how many HIGH issues the digest holds,
    how many were left out, when it last changed and its folder, or why it was not written. In the DISCORD window, a new
    optional step group, **Pick up the issue digest** (nine steps for a local scheduled task in the Claude desktop app),
    shown only while a destination is an issue desk. Two new link keys, `claude-tasks` and `claude-privacy`. No new CSS.
  - **Changed route:** `GET /api/issues` adds `digest`: `{path, shown, left_out, made, why?}` (null with no desk; `shown`,
    `left_out` and `made` null until it is first written).
  - **New folder the server keeps:** `<courier>/issues-digest/<desk>/` (`PICKUP.md`, `digest.json`, `DIGEST.md`, `evidence/`),
    behind the model write wall (`COURIER_CONNECTOR_DIRS`) and left alone by RESET COURIER. Two new stored fields on
    an issue: `reopened_at`, and `flagged_card` (the ticket whose possible security report made its card; such an issue
    never enters the digest until that ticket's flag is cleared).
  - **For the shell:** nothing to build, and no courier change (no UPDATE CODE). `prompit_issues.ts`, `prompit_http.ts`,
    `prompit_paths.ts`, `prompit_deploy.ts`, `prompit_ui_propdesk.js`, `prompit_ui_workspace.js` and the docs change, so
    the manifest needs re-signing after the merge.
  - **Not verified** on Windows, in the Claude desktop app's dialog, or a real pickup. Tried on Linux in the tests, and the
    page in a headless browser.

- **v12.108, merged and re-signed, and desktop 0.2.84 (11 November 2026):** the five entries above (PRs #70-#74) are one
  version. WR changed eight of the PRs' issue tests, test-only (a date the tests could pass only on 10 November 2026,
  Windows path separators, two links Windows refuses without the privilege); no code changed. The signed set stays 119
  (manifest sha 5ee78f84); main's gates green on the first run (suite 2093/0/30, courier 309/0, lint 94, check, page
  checker, layout 2/2).
  - **Desktop 0.2.84, no shell change:** carries v12.107 and v12.108 (0.2.83 = v12.106; v12.107 had no build). Windows
    setup `PROMPIT_0.2.84_x64-setup.exe` (sha 1bda4623), `.deb` (037fdaa4), AppImage (d0ae14fb); dist 50 signed; desktop
    tests 34/0. Built only, installed nowhere yet. Every courier needs UPDATE CODE before an issue desk is set.

- **v12.109 (11 November 2026, on "fix and install"): THE ISSUE DESK'S SECURITY WORDS READ EVERY FOLLOW-UP. No new route,
  module, event, port, host or permission; no shell change; no courier change.**
  - **What changed:** the security word list read a ticket once, before it was sorted, so words a reply added later were
    never seen; now every pass reads each ticket's follow-ups, and a ticket not flagged yet whose follow-up holds a word is
    flagged and paged (the same 5 a desk a day) and its issue is URGENT at once (out of the digest in that pass). A
    word-for-word repeat of a ticket the operator cleared takes the clearing for its own words only: a follow-up with a
    word (before or after the repeat is sorted) takes that clearing away and flags it. A ticket the operator pressed on
    keeps its clearing for good, as before.
  - **Stored:** one new optional field on a ticket, `cleared_as` (the ticket whose clearing it took), rebuilt by type on
    load. `GET /api/issues` is unchanged.
  - **For the shell:** nothing to build beyond the version. `prompit_issues.ts`, `prompit_config.ts` and the docs change,
    so the manifest needs re-signing after the merge.
  - **Merged and re-signed, 11 November 2026:** the signed set stays 119 (manifest sha b714575e); main's gates green on the
    first run (suite 2094/0/30, courier 309/0, lint 94, check, page checker, layout 2/2).
  - **Desktop 0.2.85, no shell change** (`archive/v1309-desktop/`): Windows setup (sha 8b87025a), `.deb` (8d678561),
    AppImage (deb86bbe); dist 50 signed; desktop tests 34/0. **Installed 11 November 2026** on this PC (from 0.2.83, silent,
    the app not running; verify OK 119, manifest b714575e, every marker row true (430), the ten v12.107 to v12.109 rows
    False before; settings unchanged) and the **Steam Deck** (from 0.2.83; hash checked there; the three launchers moved,
    backups `appimage/launchers-before-0285/`; `deck-109.py`: v12.109 signed, the laid-out folder OK 50, every check PASS
    but the same two Gemma fit rows as before, the engines' settings unchanged, the app closed). **Not the VMs yet:** the
    Linux VM has the `.deb` in `~/Downloads` (hash checked there) for the operator's `sudo apt install`; the Windows VM was
    off. 0.2.84 was installed nowhere.
  - **Windows VM, 11 November 2026, on "update windows VM":** 0.2.85 from 0.2.83 by `send-0285.sh`, `task0285.cmd`,
    `vmwait0285.ps1`, `vmverify0285.ps1` (made by `mk-vm1309.cjs`): installer hash 8b87025a checked there, the ten new
    marker rows False before; the courier task paused and its processes stopped for the install, then running again on
    the new deno (report 5 s old); verify OK 119, manifest b714575e, every marker row true. `vmclean0285.ps1` removed my
    8 files and the one-off task (C: 6.19 GB free). The app was not started there.
- **v12.110 (11 November 2026, on "I forgot to commit the re-signed previous version. There's new pulled merge. Resolve,
  merge, re-sign, build desktop for all open VMs and PCs you can reach"; PR #75, built in a cloud session and merged on
  GitHub by the operator): ICON BUTTONS. No new route, module, event, port, host or permission; no shell change; no
  courier change.**
  - **What changed (page only):** text symbols became drawn icons, their words kept: Budget's pencil, Engine paths' gear,
    the Pump card's fold (a chevron both ways), the plus on NEW PROP, NEW SKILL, the terminal's NEW and add destination,
    PROMPORT's minus and plus, and both Rename pencils (skill row, chat row). Word buttons became icon buttons named by
    `title` and `aria-label`: Browse (4), both folder pickers' up (a folder with an arrow up), SKILLS' folder and the
    shelf folder, a picture's view and delete in ISSUES, a Prop row's remove in the connector windows, a profile's
    settings and edit, and the right panel's Shell, Resources and Review tabs (icon alone). One drawing set (`UI_ICONS`,
    `uiIcon`, `uiIconButton` in `prompit_ui_core.js`) built with `createElementNS`; index.html's inline copies are held
    equal by a test. Icon-only buttons are 24 px or more; the bin turns the danger colour on hover and still asks once;
    a disabled `.iconsq` dims.
  - **For the shell:** nothing to build beyond the version. `index.html`, `prompit.css` and eight `prompit_ui_*.js`
    change, so the manifest needs re-signing after the merge. The shell's own sources name none of the changed buttons
    (searched 11 November 2026); anything that finds one by its old word must use its `aria-label` now.
  - **Brought in:** the operator's pull was refused because main still held the uncommitted v12.108/v12.109 merge. Those
    six files were saved (`archive/v1310-build/main-uncommitted/`, each equal to WR's but the signed manifest), restored,
    and the pull fast-forwarded to `7654e81`; PR #75 came into WR three-way on base `9681efd`
    (`archive/v1310-build/into-wr.cjs`; the contract, manual and test merged cleanly). Main's next commit carries
    v12.108, v12.109 and v12.110 together.
  - **Merged and re-signed, 11 November 2026:** the signed set stays 119 (manifest sha 1cdcdbe9); main's gates green on the
    first run (suite 2095/0/30, courier 309/0, lint 94, check, page checker, layout 2/2).
  - **Desktop 0.2.86, no shell change** (`archive/v1310-desktop/`, made by `mk-desktop-1310.cjs` from 0.2.85's): Windows
    setup (sha fd4e6956), `.deb` (975c15bd), AppImage (593a681c); dist 50 signed; desktop tests 34/0. **Installed 11
    November 2026** on this PC (from 0.2.85, silent, the app not running; verify OK 119, manifest 1cdcdbe9, every marker row
    true (433), the four v12.110 rows False before; settings unchanged) and the **Steam Deck** (from 0.2.85; hash checked
    there; the three launchers moved, backups `appimage/launchers-before-0286/`; `deck-110.py`, run under a 25-minute
    inhibitor in its own user unit (polkit refuses one taken straight over ssh) that was stopped after: v12.110 signed, the
    laid-out folder OK 50, the page's icon set present, every check PASS but the same two Gemma fit rows as before, the
    engines' settings unchanged, the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked there; 0.2.85
    installed) for the operator's `sudo apt install`; the Windows VM was off.
  - **Windows VM, 11 November 2026, on "update windows VM":** 0.2.86 from 0.2.85 by `send-0286.sh`, `task0286.cmd`,
    `vmwait0286.ps1`, `vmverify0286.ps1` (made by `mk-desktop-1310.cjs`): installer hash fd4e6956 checked there, the four new
    marker rows False before; the courier task paused and its processes stopped for the install, then running again on
    the new deno (report 2 s old); verify OK 119, manifest 1cdcdbe9, every marker row true. `vmclean0286.ps1` removed my
    8 files and the one-off task (C: 14.21 GB free). The app was not started there.
- **v12.111 (14 November 2026, on "pulled changes. Yes on the 3 pro-strata changes. Check, merge, re-sgn, build desktop for all pcs and vm"; PR #76, built in a cloud session and merged on GitHub by the operator): vLLM, A THIRD TEXT ENGINE (LINUX). No new route, module, event,
  file, port, host or permission; no shell change; no courier change.**
  - **What the desktop will see:** PROVIDER gains **vLLM (PROMPIT starts it, Linux)**. Off Linux it is listed greyed out
    with the reason, and nothing non-empty of its settings is stored. vLLM is never bundled, searched for or downloaded:
    the operator sets its program and models folder under Engine paths.
  - **API:** `/api/llama/status` `engine` can be "vllm", and the status gains `vllm` {program, modelsDir, options,
    supported, available, problem, parsers, budget}. `/api/llama/settings` accepts `vllm_program`, `vllm_models_dir` and
    `vllm_options`. `/api/llama/models` gains `vllm` {dir, models, empty, tool_parsers, reasoning_parsers}. Settings gain
    `engine: "vllm"` and `parsers` {tool, reasoning}. State gains `vllm_program`, `vllm_models_dir`, `vllm_options`,
    `vllm_parsers`; RECENT LOADS entries can say `engine: "vllm"`. vLLM uses the engine port (8080).
  - **The shell pane:** `LLAMA_LOG` gains `src: "vllm"`, its lines read `[vllm]`, including the speed line PROMPIT times.
  - **Stopping:** vLLM is spawned as the leader of a process group of its own (Deno's `detached`), and STOP, the server's
    shutdown, a crash and END ORPHANED ENGINE signal that whole group, so its worker processes end with it. llama.cpp and
    Strata are spawned as before.
  - **For a Windows build later:** none. vLLM is refused off Linux, and the engine job object is unchanged.
  - **Signed files changed (14):** `index.html`, `prompit_chats.ts`, `prompit_engine.ts`, `prompit_loop.ts`,
    `prompit_request.ts`, `prompit_run.ts`, `prompit_state.ts`, `prompit_stream.ts`, `prompit_ui_chat.js`,
    `prompit_ui_core.js`, `prompit_ui_engine.js`, `prompit_ui_history.js`, `prompit_ui_rail.js`, `prompit_ui_wire.js`.
    Re-sign after the merge.
  - **Not verified:** a real vLLM, any GPU, load times, memory, real parsers, vLLM's real process tree, Windows, and the
    desktop app. The tests use stand-ins.
- **v12.111 (14 November 2026, on "pulled changes. Yes on the 3 pro-strata changes. Check, merge, re-sgn, build desktop for all pcs and vm"; PR #78, built in a cloud session and merged on GitHub by the operator): PROPS ON vLLM, ONE AT A TIME. No new route, module or event.**
  - **API:** each `BUTLER_STATUS` row gains `engine_wait`: why its next task waits on the engine, or null. The audit log
    gains the kind `butler-waits`, written once when a wait starts or its reason changes.
  - **What the desktop will see:** a Prop in a vLLM folder runs on vLLM; in Prop mode PROVIDER shows that engine, greyed.
    A Prop waiting on the engine says why on its row. No shell change; vLLM stays Linux only.
- **v12.111 (14 November 2026, on "pulled changes. Yes on the 3 pro-strata changes. Check, merge, re-sgn, build desktop for all pcs and vm"; PR #80, built in a cloud session and merged on GitHub by the operator): A PROP FOLDER'S ENGINE CAN BE CHANGED. No new route, module or event.**
  - **API:** `POST /api/prefs` answers `{ ok: true, refused }` when it keeps a Prop folder's stored `provider` (that Prop is
    working, Pro-Strata either side, or vLLM off Linux). `BUTLER_STATUS`'s `profiles` gain `engine_kind` (`llama`, `vllm`
    or `strata`) and `parsers`. `/api/profiles/save` takes a vLLM profile (`engine: "vllm"` with its parsers) and refuses a
    Pro-Strata one. The audit log gains the kind `butler-engine-changed`.
  - **What the desktop will see:** in Prop mode PROVIDER picks llama.cpp or vLLM while the Prop is not working (a
    Pro-Strata folder's stays greyed). The profile editor has an ENGINE row. A task whose profile names the other engine
    swaps it between tasks, never while a run uses it. No shell change; vLLM stays Linux only.
- **v12.111 (14 November 2026, on "pulled changes. Yes on the 3 pro-strata changes. Check, merge, re-sgn, build desktop for all pcs and vm"; PR #81, built in a cloud session and merged on GitHub by the operator): SEVERAL PROPS AT ONCE ON vLLM. No new route, module or event.**
  - **API:** `BUTLER_STATUS` keeps `running` (the first Prop working, or null) and gains `running_all` (every Prop working,
    in the order they started) and `parallel` (the setting, 1 to 4). Each row's `state` and `current` are that Prop's own.
    `prompit_state.json`'s `ui` gains `prop_parallel` (1 to 4; 2 when absent). `POST /api/butler/stop` with no `project`
    now stops every Prop task in flight (it stopped the one there was); with one named, only that Prop's.
  - **What the desktop will see:** while vLLM is the engine, up to that many Props show WORKING at once, each with its own
    task and STOP; PROMPORT lights each one's building. On llama.cpp and Pro-Strata nothing changes. No shell change.
  - **Merged and re-signed, 14 November 2026:** the signed set stays 119 (manifest sha 1fb1c6a2); main's gates green on the
    first run (suite 2133/0/30, courier 309/0, lint 94, check, page checker, layout 2/2).
  - **Desktop 0.2.87, no shell change** (`archive/v1311-desktop/`, made by `mk-desktop-1311.cjs` from 0.2.86's): Windows
    setup (sha 50c0f589), `.deb` (2783e93c), AppImage (c95155a5); dist 50 signed; desktop tests 34/0. The Windows setup was
    built while the Linux VM ran an engine test (`NO_LINUX=1`); the `.deb` and the AppImage after it, by `linux-leg.sh`,
    which verified main (OK 119) and dist (OK 50) again first. **Installed 14 November 2026** on this PC (from 0.2.86,
    silent, the app not running; verify OK 119, manifest 1fb1c6a2, the six v12.111 rows False before and true after,
    settings unchanged; one older row, "v12.105 the server names the engine Pro-Strata", read False until its pattern was
    widened: PR #76 put `vllm: "vLLM"` after `strata: "Pro-Strata"` in `ENGINE_KIND_NAME`, so `strata: "Pro-Strata" };`
    no longer matched; the name itself is unchanged; then every row true) and the **Steam Deck** (from 0.2.86; hash checked
    there; the three launchers moved, backups `appimage/launchers-before-0287/`; `deck-111.py` under its own inhibitor
    unit, stopped after: v12.111 signed, the laid-out folder OK 50, the v12.111 rows PASS, 36 PASS in all; FAIL the same
    two Gemma fit rows as before, and "the saved Strata paths still name the engine-ps build", which is the check's and
    not the build's: the Deck app was pointed at `engine-one` on 13 November; the engines' settings unchanged (13 keys),
    the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked there; 0.2.86 installed) for the
    operator's `sudo apt install`; the Windows VM was off.
- **v12.112 (15 November 2026, on "pulled updates. Checck, merge, re-sign, build desktop for all pcs and vms"; PR #84, built in a cloud session and merged on GitHub by the operator): vLLM'S OWN SPEED, AND A LIVE SPEED ON vLLM. No shell change, no new route,
  module, event, port or permission.**
  - **The launch line:** vLLM gains `--enable-per-request-metrics`, one of PROMPIT's fixed flags (not an operator option),
    so vLLM times each reply itself. **The request body** to vLLM asks `stream_options: {include_usage: true,
    continuous_usage_stats: true}`; llama.cpp's and Pro-Strata's are unchanged.
  - **`SPEED_LIVE`** (page only, v12.100 above) is now also sent on a vLLM run, a Prop's included, and gains `by`:
    `"prompit"` (timed by PROMPIT) or `"vllm"` (vLLM's own final figures). Pro-Strata's frames are unchanged. Nothing in
    the shell reads it.
  - **What the desktop will see:** the shell pane's vLLM lines read `[vllm]` (v12.111 above said so; the page still
    wrote `[llama]`); on vLLM the counter strip shows the speed, each working Prop's row in the PROPS roster shows its
    own, and `LOOP_DONE`'s `metrics_note` and `run_card` say whose figures they are. No shell change.
- **v12.112 (15 November 2026, on "pulled updates. Checck, merge, re-sign, build desktop for all pcs and vms"; PR #85, built in a cloud session and merged on GitHub by the operator): A PREFIX-CACHE SALT PER FOLDER ON vLLM. No shell change, no new route, module,
  event, port or permission.**
  - **The request body** to vLLM gains `cache_salt`: 64 lowercase hex characters, one per folder (keyed by its path), one
    shared by requests with no folder, made in memory the first time and never stored. Sent only while vLLM is the engine;
    llama.cpp's and Pro-Strata's bodies are unchanged. It is a secret to PROMPIT's redaction: no event, status, log or
    record carries it.
- **v12.112 (15 November 2026, on "pulled updates. Checck, merge, re-sign, build desktop for all pcs and vms"; PRs #82, #83 and #86, built in cloud sessions and merged on GitHub by the
  operator, with three fixes at the merge): ACTION CARDS SAY WHAT HAPPENED; SECRETS REDACTED BEFORE EVERY CUT. No shell
  change, no new route, module, port or permission.**
  - **One new socket event, page only:** `ACTION_OUTCOMES` (payload: one reply's outcomes, `{at, head, o, why?}` each,
    `o` one of done, refused, held, unchanged, not run), sent when a step's actions have run, in Pep, Pump and Prop runs.
    Nothing in the shell reads it. A chat transcript's assistant messages may carry `acts` (one list per reply), kept
    within 600,000 characters of their own, the oldest going first, and redacted on every save like the content.
  - **Redaction:** text that can hold a secret is redacted whole before it is cut (refusals, loop observations, audit
    lines, `--log`, action-card reasons); `LLAMA_LOG` pieces of a long line hold back their end into the next piece,
    and what is left when an engine's stream ends is now sent (it was dropped). A sandbox run PROMPIT stopped keeps its
    output, less only an end that is the start of a secret.
  - **What the desktop will see:** each action card in the chat says done, refused, held, unchanged or not run, with
    PROMPIT's reason, and the tally counts items; a Prop's LOGS hold each line once; OUTBOX's count line counts rows that
    go out by themselves apart from those waiting for a person. No shell change.
  - **Signed files changed (30):** the 29 the PRs changed (`index.html`, `prompit.css`, `prompit_actions.ts`,
    `prompit_api.ts`, `prompit_attachments.ts`, `prompit_chats.ts`, `prompit_engine.ts`, `prompit_hall.ts`,
    `prompit_loop.ts`, `prompit_looptools.ts`, `prompit_looptypes.ts`, `prompit_outbox.ts`, `prompit_pep.ts`,
    `prompit_propdesk.ts`, `prompit_propstore.ts`, `prompit_request.ts`, `prompit_run.ts`, `prompit_sandbox.ts`,
    `prompit_secrets.ts`, `prompit_stream.ts`, `prompit_telegram.ts`, `prompit_wire.ts` and seven `prompit_ui_*.js`)
    and `prompit_config.ts` (the version). The signed set stays 119.
  - **Not verified:** a real vLLM with these PRs (the tests use stand-ins), Windows beyond the suite, the desktop app's
    own run of a chat with action cards.
  - **Merged and re-signed, 15 November 2026:** the signed set stays 119 (manifest sha 5fb2004b); main's gates green on the
    first run (suite 2182/0/30, courier 309/0, lint 94, check, page checker, layout 2/2).
  - **Desktop 0.2.88, no shell change** (`archive/v1312-desktop/`, made by `mk-desktop-1312.cjs` from 0.2.87's): Windows
    setup (sha e37c2860), `.deb` (856cde0c), AppImage (bab0081b); dist 50 signed; desktop tests 34/0; Windows and Linux
    built in parallel (the Linux VM was idle). **Installed 15 November 2026** on this PC (from 0.2.87, silent, the app not
    running; verify OK 119, manifest 5fb2004b, the eight v12.112 rows False before and true after, settings unchanged; one
    older row, "v12.80 timings reset per request and summed per run", read False until its pattern was widened: PR #84
    made the call `addTimings(speed, vt ? vt.engine : cut ? undefined : finish.timings, vt?.prompit)`, llama.cpp's path
    unchanged; the widened pattern takes the old and new lines and refuses a broken one; then every row true) and the
    **Steam Deck** (from 0.2.87; hash checked there; the three launchers moved, backups `appimage/launchers-before-0288/`;
    `deck-112.py` under its own inhibitor unit `zz-check112`, finished: v12.112 signed, the laid-out folder OK 50, the
    v12.112 row PASS, its old engine-ps row now asks that the saved Strata paths name files that are there (PASS,
    `engine-one`), 38 PASS in all; FAIL only the two Gemma fit rows known since v12.101; the engines' settings unchanged
    (13 keys), the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked there; 0.2.87 installed) for
    the operator's `sudo apt install`; the Windows VM was off (SSH timed out), not updated.
- **v12.113 (15 November 2026, on "pulled cloud changes. Check, merge, re-sign, build desktop, update all pcs and vm";
  PRs #87-#90, built in cloud sessions and merged on GitHub by the operator, with one test fixed for Windows at the
  merge): FINISH-LINE DETAILS REDACTED WHERE THEY ARE MADE; ROLLBACK IN HISTORY; TEN SWITCHES; KV QUANT'S FOUR CACHES. No
  shell change, no new route, event, module, port or permission.**
  - **KV QUANT is a choice of four** (`f16`, `q8_0`, `q4_0`, `q8_0/q4_0` = K q8_0 with V q4_0). `prompit_state.json`'s
    `kv_quant` is now one of those strings; a stored `true` reads as `q8_0` and `false` as `f16`, and the next save writes
    the string. **A version before v12.113 reads a string `kv_quant` as unset (KV QUANT off)**, so going back to an older
    build loses the setting, nothing else. `GET /api/llama/status` says `kvQuant` as the string, adds `kvChoices` and
    `runningKv`; `POST /api/llama/tune` takes the four names or the old booleans and refuses anything else (400). The
    shell reads none of these.
  - **llama.cpp's launch line** may now carry `--cache-type-k q4_0 --cache-type-v q4_0`, or `q8_0` with `q4_0`, from the
    fixed table only. On Pro-Strata q4_0 and the mix run q8_0 where its engine keeps one, f16 elsewhere, and the start
    says so.
  - **What the desktop will see:** ROLLBACK under HISTORY's chat list (with the tree in PROPS > FOLDERS and Promport's
    files view); ten settings drawn as switches; KV QUANT's menu with four entries. A finish-line check's detail shows
    redacted text (it showed raw output cut at 1,500 characters).
  - **Signed files changed (18):** the 17 signed files of the PRs' 19 (`PROMPIT_MANUAL.md` and `prompit_test.ts` are
    not signed) and `prompit_config.ts` (the version): `index.html`, `prompit.css`, `prompit_api.ts`, `prompit_chats.ts`,
    `prompit_engine.ts`, `prompit_loop.ts`, `prompit_looptools.ts`, `prompit_pages.ts`, `prompit_rules.ts`,
    `prompit_run.ts`, `prompit_scriptreads.ts`, `prompit_state.ts` and five `prompit_ui_*.js`. The signed set stays 119.
  - **Not verified:** q4_0 or the mix on a real llama.cpp load (the tests use the launch line and stand-ins), Windows
    beyond the suite, the Windows VM (off).
  - **Desktop 0.2.89, no shell change** (`archive/v1313-desktop/`, made by `mk-desktop-1313.cjs` from 0.2.88's): Windows
    setup (sha 45c99f49), `.deb` (b3cc4fb0), AppImage (1bc78eee); dist 50 signed; desktop tests 34/0. **Installed 15
    November 2026** on this PC (from 0.2.88, silent, the app not running; verify OK 119, manifest df2d3564, the five
    v12.113 rows true, settings unchanged; PR #89's row reads `.cw-switch:disabled{`, because `.cw-switch{` was already in
    v12.112) and the **Steam Deck** (from 0.2.88; hash checked there; the three launchers moved, backups
    `appimage/launchers-before-0289/`; `deck-113.py` under its own inhibitor unit `zz-deck113`: v12.113 signed, the
    laid-out folder OK 50, the v12.113 row PASS, 39 PASS in all; FAIL only the two Gemma fit rows known since v12.101; the
    engines' settings unchanged (13 keys), the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked
    there; 0.2.88 installed) for the operator's `sudo apt install`; the Windows VM was off (SSH timed out), not updated.
- **v12.114 (15 November 2026, on "add q4 and q8-q4 kv quant support for Pro-Strata since it blocks its implementation in
  prompit", approved as "A: front end, B: strata-poly, C: PROMPIT, Fix Flash-Next record"; this is C): KV QUANT'S q4_0
  AND K q8_0, V q4_0 RUN ON PRO-STRATA. No shell change, no new route, event, module, port, permission or setting.**
  - **API:** `GET /api/llama/models` entries lose `strata_q8` and gain `strata_kv`: per KV QUANT choice (`f16`, `q8_0`,
    `q4_0`, `q8_0/q4_0`), `{ kv, note }`, the cache that choice runs for that model on Pro-Strata and the sentence the
    start says when that is not the choice; null for a model whose header could not be read, or when the Strata engine is
    not `strata-poly`. The route is now async (it may run the two Pro-Strata programs' `--help` once per build, Linux
    only, and only for paths the Engine paths checks passed). The shell reads none of these.
  - **What runs:** a Pro-Strata build from 15 November 2026 lists its caches on its `--help` (strata-poly
    `kv formats: ...`, the front end `kv formats for strata: ...`). Where the line names them, q4_0 passes `--kv q4_0`
    and the mix `--kv k8v4` (Qwen3.5/3.6 MoE models with heads of 256 values; Qwen3.8 Flash-Next through the front end);
    otherwise q8_0 runs, as before, and the start says so. Flash-Next with KV QUANT off still passes nothing, and its
    records now say the 8-bit cache the front end gives it (`q8_0`), where they said `f16`. A Strata load's `kv` may now
    be `q4_0` or `q8_0/q4_0` in `engine_loads` and `runningKv`, and where the engine names its cache as it loads
    (strata-poly's `<fmt> KV cache:` line, the front end's `started as ... --kv` line), the records take the engine's word.
  - **Not verified here:** the live runs are listed in the register entry.
  - **Merged to main 16 November 2026** (`archive/v1314-merge/`): the eight files, verify after the copy named exactly the
    four signed ones (`index.html`, `prompit_config.ts`, `prompit_engine.ts`, `prompit_ui_engine.js`), signed OK 119
    (manifest sha 98e80252).
  - **Desktop 0.2.90, no shell change** (`archive/v1314-desktop/`, made by `mk-desktop-1314.cjs` from 0.2.89's): Windows
    setup (sha d5da1068), `.deb` (e4e64855), AppImage (ce7f0b29); dist 50 signed; desktop tests 34/0. **Installed 16
    November 2026** on this PC (from 0.2.89, silent, the app not running; verify OK 119, manifest 98e80252, the four
    v12.114 rows true, settings unchanged) and the **Steam Deck** (from 0.2.89; hash checked there; the three launchers
    moved, backups `appimage/launchers-before-0290/`; `deck-114.py` under its own inhibitor unit `zz-check114`: v12.114
    signed, the laid-out folder OK 50, the v12.114 row PASS; FAIL only the two Gemma fit rows known since v12.101; the
    engines' settings unchanged (13 keys), the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked
    there; 0.2.88 installed) for the operator's `sudo apt install`. The Windows VM no longer exists (the operator, 16
    November 2026); its scripts are made from habit and are not to be run.
- **v12.115 (16 November 2026, on "Go on A-E": QFN's MTP file detected, and Pro-Strata's own settings on the ENGINE
  panel). No shell change, no new event, port or permission. MERGED to main on 16 November 2026 together with the
  cloud PRs #91-#105, which add one signed file (`prompit_reader.ts`, below); desktop 0.2.91.**
  - **MTP head files:** a GGUF whose header says it has fewer MTP layers than blocks and whose tensor list holds only
    those last blocks is an MTP head (unsloth's `Qwen3.8-Flash-Next-MTP-*.gguf`, `Qwen3.8-27B-mtp-*.gguf`), never a
    model. Both were listed as models before. `GET /api/llama/models` keeps `mtp_heads` (every head) and gives each
    model its own `mtp_heads`: the heads that may go with it (a head cut out of a model only with a model of its
    architecture and size). The ENGINE panel's and the profile editor's MTP pickers offer that list.
  - **One new route: `POST /api/llama/strata-tune`**, behind the token like every `/api/` route: `{ skip, bias,
    reserve }`, each `"auto"` or a number in its range (400 otherwise); a key not sent is kept. Answers `{ ok, status }`.
  - **API:** `/api/llama/status` and `LLAMA_STATUS`: `strata` gains `tune` `{ skip, bias, reserve }` (null = Auto).
    `GET /api/llama/models` entries gain `strata_tune` `{ auto: { skip?, bias? }, bias }` (what Auto passes for the model
    through the set programs, and whether a set CACHE BIAS would be passed, both from the start's own plan, so a
    Pro-Strata without part C shows Flash-Next's Auto bias as off; null when the Strata engine is not `strata-poly`).
  - **Settings:** `prompit_state.json` gains `strata_skip`, `strata_bias`, `strata_reserve` (null = Auto). For a
    `strata-poly` engine, a stored `strata_options` line that carried `--tail-skip`, `--cache-bias` or
    `--vram-reserve-mib` has them moved into these when read (the Steam Deck's `--tail-skip 4 ... --vram-reserve-mib
    2048` becomes EXPERT SKIP 4 and VRAM RESERVE 2048, the rest of its line unchanged), and the engine options refuse
    them from then on. An older PROMPIT reading the file after that loses those three from the line.
  - **What runs:** Auto passes `--tail-skip 4 --cache-bias 0.5` for Qwen3.5/3.6 MoE and Qwen3.8 Flash-Next, `--tail-skip 4`
    for a gemma4 model whose header names its experts (26B-A4B; not E4B or 12B), nothing for other models; on shared
    graphics memory (`vramKind` "amd-shared", a Steam Deck) VRAM RESERVE's Auto passes `--vram-reserve-mib 2048` for a
    model strata-poly runs itself (START reads the VRAM figure before it plans). A START also leaves out an
    `--expert-profile FILE` (or `=FILE`) from the engine options when the file plainly belongs to another model, with a
    NOTICE: the options line is shared by every model and strata-poly writes its counts over the file. `strata_tune.auto`
    gains `reserve`. CACHE BIAS reaches Flash-Next only through a Pro-Strata front end whose `--help` has the line
    `tuning for strata: ... --cache-bias ...` (Pro-Strata's part C, built only in test folders, installed nowhere). A
    value Auto cannot pass is named in the start's `Pro-Strata tuning:` log line, never a NOTICE; a value the operator
    set that the build cannot take is a NOTICE.
  - **Verified on Linux:** the page in the Browser pane on a scratch copy; a Pro-Strata START through the app on the
    Linux VM with the new settings (Auto and set), the head and part C's front end, and STOP leaving nothing. On the
    Steam Deck, after the three fixes (a scratch PROMPIT from WR with the app's engine-one, every setting Auto, the
    profile path on a COPY): the listing's Auto per model as above; Gemma 4 26B-A4B ran with `--tail-skip 4
    --vram-reserve-mib 2048` and no `--expert-profile`, the NOTICE said why, a Pep answer finished (69 s), and the profile
    copy was unchanged; Qwen3.6 ran with its own profile, `--cache-bias 0.5` and 2048; Flash-Next (routed) ran with
    `--tail-skip 4` and the front end's own reserve (1,200) and profile; STOP left nothing.
  - **Not verified:** Windows beyond the suite; the desktop shell; llama.cpp loading a cut MTP head; any installed
    Pro-Strata with part C (none has it). On the Steam Deck the app's engine-one drops an MTP head ("not passed"; it
    needs engine-mtp or newer), and by the code PROMPIT's load record would still say "decoding mtp (its MTP head
    file)" there (read from the code, not seen through the app).
  - **PRs #91-#105 (cloud, 16 November 2026), merged in this version.** No shell change, no new route, event, port,
    permission or network destination.
    - **One new signed REQUIRED file, `prompit_reader.ts`** (the signed set goes 119 -> 120): the read wall's child. A
      Pump or Prop run now starts one Deno child per file read (the same `deno` the write worker uses, under the same Job
      Object on Windows; `--allow-read=<project>`, no write, the scoped deny flags). The shell needs nothing new: it ships
      the file because `prompit_package.ts` lists it in `VERBATIM` and the manifest names it. A shell whose own file list
      or hash check names PROMPIT's files one by one must include it, or a signed start refuses.
    - **Linux:** a second bubblewrap wrap for the reader alone (system library folders, the runtime, the reader file and
      the project read-only, an empty temp folder). Proved by the self-test before each loop; when it does not hold, the
      reader runs in the ordinary wrap and the run's first line says why. Like the write worker, the reader starts with
      a cleared environment (`sandboxEnv()`: HOME, PATH, TMPDIR, DENO_DIR and, on Windows, the system's own few).
    - **KV QUANT moves from the engine sheet into the ENGINE panel** (#95), saved the moment it is picked through the
      existing `POST /api/llama/tune` (`kv_quant`); same values, same setting. It sits in the same panel as v12.115's
      Pro-Strata rows.
    - Also, no API change: the loop's reads are sized to the room before a handoff (#91, #94, #97); Pep continues a cut
      file block up to three times and writes only the joined, complete file (#99); the project's fences and the support
      and issue walls also judge the real path behind a link inside the project (#100, #101); a delete checks a rollback
      point's content before reusing it (#96); the fence list looks inside a folder fenced whole for hard links (#105);
      Promport's insides fit long names (#92). The courier's code is unchanged (one test file): no UPDATE CODE.
    - **Verified:** the Windows suite with every PR in (2,413 passed, 0 failed); on Windows the reader refuses a
      junction inside the project that points outside it, for a text, bytes, digest and list request alike (`lstat`
      reports a junction as a link); the Linux VM's suite (the ten read wall 3 tests under bubblewrap ok). From the BUILT
      artifacts, started signed with their own launchers (51 files): one Pump run on the PC from `dist`, on the Linux VM
      and on the Steam Deck from `prompit-linux.tar.gz`, read a file and searched through the reader, refused a deny-read
      file with its text kept out, and left no reader running (2 reader starts: 60 ms on the PC, 75 ms on the VM, 115 ms
      on the Deck). **Not verified:** the read wall driven through the desktop shell's own window by hand.
- **v12.117 (17 November 2026, on "Include it with the resources update and the cloud changes I pulled. Do those, merge,
  re-sign, build desktop and update all machines"): a SHELL change on Linux, the file cache on the Resources tab, PR #1. No
  new route, event, port, permission or signed file (the signed set stays 120).**
  - **Shell (`src-tauri/src/gl_linux.rs`, new; `main.rs` calls it first; `appimage_env.rs` removes what it set from every
    child):** on Linux, when the boot card (`/sys/class/drm/card*/device/boot_vga`) is the only one and has no render node,
    Mesa's glvnd vendor file exists, and the operator set neither `__EGL_VENDOR_LIBRARY_FILENAMES` nor
    `LIBGL_ALWAYS_SOFTWARE`, the shell sets `__EGL_VENDOR_LIBRARY_FILENAMES` to Mesa's file and `LIBGL_ALWAYS_SOFTWARE=1`
    for itself before GTK and WebKit start, and says so on stderr. Measured cause: a VM's QXL screen beside a passed-through
    NVIDIA card, where WebKitGTK 2.52 got NVIDIA's EGL, turned GPU drawing off and drew CSS 3D flat in PREVIEW. The server,
    the terminal, llama-server, sd-cli and xdg-open never inherit the two variables. Windows unchanged.
  - **PROMPIT:** `/api/meter`'s `mem` may carry `{ k: "File cache", used, total, calm: true }` on Linux (the page shows it
    after RAM, never amber). PR #1: the composer's attach button is a plus, the microphone always in the row, gray until AUD.
  - **Desktop 0.2.93, a shell change** (`archive/v1317-desktop/`, made by `mk-desktop-1317.cjs` from 0.2.92's): setup
    `dd0a0dd4`, `.deb` `6bf0772f`, AppImage `26b3ba54`; the laid-out folder 51 files, manifest 9d81955f. The shell's Linux
    tests on the VM 39/0 (4 new), live 1/0. Installed 17 November 2026 on this PC (from 0.2.92, silent; verify OK 120, 461
    marker rows true, settings unchanged) and on the **Steam Deck** (hash checked; the three launchers moved, backups
    `appimage/launchers-before-0293/`; `deck-117.py`: v12.117 signed, the folder OK 51, the file cache row read live
    (10.1 GB, calm), engines' settings unchanged (17 keys); FAIL only the two Gemma fit rows known since v12.101; the app
    closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked; 0.2.92 installed) for the operator's
    `sudo apt install`; the shell change itself is NOT yet seen in the installed app there.
- **v12.116 (17 November 2026, on "Check, merge, re-sign, build desktop, update machines"): the thinking-cap notice
  names the engine that ran the request. No shell change, no new route, event, port, permission, setting or signed
  file (the signed set stays 120).**
  - The NOTICE PROMPIT shows when a reply thinks far past the cap it was sent keeps its event and its trigger; only its
    words change. It said "update llama.cpp" whatever engine ran; it now names llama.cpp, Pro-Strata or vLLM and that
    engine's own fix, and it no longer fires for a request that carried no cap (a vLLM with no reasoning parser).
  - Pro-Strata's front end (C:\path\to\pro-strata 972603ef5) keeps `reasoning_budget_tokens` as llama.cpp does and says so in its
    `--help` (`thinking cap: reasoning_budget_tokens`); PROMPIT reads that line in the same `--help` probe it already
    runs on Linux for the KV formats. Nothing new runs.
  - **Desktop 0.2.92, no shell change** (`archive/v1316-desktop/`, made by `mk-desktop-1316.cjs` from 0.2.91's):
    setup `d1911e16`, `.deb` `e98239ed`, AppImage `e3e4434e`; the laid-out folder 51 files, manifest a647b7eb. Installed
    17 November 2026 on this PC (from 0.2.91, silent, the app not running; verify OK 120, every marker row true, the
    three v12.116 rows among them, settings unchanged) and on the **Steam Deck** (hash checked there; the three
    launchers moved, backups `appimage/launchers-before-0292/`; `deck-116.py`: v12.116 signed, the laid-out folder OK 51,
    the v12.116 row PASS, the engines' settings unchanged (16 keys); FAIL only the two Gemma fit rows known since
    v12.101; the app closed). The Linux VM has the `.deb` in `~/Downloads` (hash checked there; 0.2.91 installed) for
    the operator's `sudo apt install`.
- **v12.118 (18 November 2026, on "Pulled cloud PRs. Fetch, merge, re-sign, build desktop, update everything"): Pump's
  tag-loop detector counts Qwen's closing tool-call tags; PRs #2-#5. No shell change, no new route, event, port,
  permission or signed file (the signed set stays 120); one new UI setting.**
  - **The loop (`prompit_loop.ts`):** a reply line that is nothing but `</parameter>` or `</function>` now counts toward
    the answer channel's bare-tag cut (six cut the step), measured on a Qwen3.6 reply that wrote `</parameter>` 5,397
    times. The cut's audit line and the note to the model name it.
  - **PRs #2-#5 (built in cloud sessions and merged on GitHub by the operator):** the right panel's split view (Shell and
    Resources as two rows; the setting `ui.right_split`, a boolean, sanitised like the panel's other settings); the Review
    line count gives way at the narrowest width; a Pump or Prop reply's long working-out folds into a WORKING NOTES card
    (drawing only); a code fence split across stream pieces is counted (`countFencesFrom`), and a retag goes before the
    closing tag's own reasoning piece. The page's socket events are unchanged.
  - **Desktop 0.2.94, no shell change** (`archive/v1318-desktop/`, made by `mk-desktop-1318.cjs` from 0.2.93's):
    setup `0161e503`, `.deb` `fb66bcb3`, AppImage `d19c65ed`; dist 51 files; the app manifest d82e4b41 (120 files). Installed 18 November 2026 on this PC
    (from 0.2.93, silent, the app not running; verify OK 120, all 463 marker rows true, settings unchanged) and on the
    **Steam Deck** (hash checked there; the three launchers moved, backups `appimage/launchers-before-0294/`; `deck-118.py`:
    v12.118 signed, the laid-out folder OK 51, the v12.118 row PASS, every row PASS, the engines' settings unchanged
    (18 keys); the app closed). WSL's release updated to v12.118 (verify OK 51, settings unchanged). The Linux VM, now
    at `<lan-ip>`, has the `.deb` in `~/Downloads` (hash checked there; 0.2.93 installed) for the operator's
    `sudo apt install`.
- **v12.119 (18 November 2026, on "pulled the PRs. Check, merge, re-sign, build desktop, update everything." and "Include
  any prompit update, if any."): Pep keeps each message's budget figures, and under WSL a llama.cpp load that cannot fit
  the card is asked about first; PRs #6-#7. No shell change, no new route, event, port, permission, setting or signed file
  (the signed set stays 120).**
  - **PR #6 (Pep):** a Pep message's short budget figures are stored on its user turn in the transcript beside the server
    (`figures`, one fixed shape, dropped in any other) and sent with it on every later request, so a follow-up reuses
    the engine's prompt cache. `/api/chat` and a reopened saved chat send the page the turns WITHOUT that field
    (`chatForPage`); the page's message shape is otherwise unchanged. The chat folds a reply that repeats `[budget about
    …]`, as it does the long note (display only).
  - **PR #7 (WSL):** `POST /api/llama/start` and `/api/llama/restart` answer 409 with `needs_yes` and `ask` (the shape the
    Steam Deck's question already uses, carried by the page's existing `askFreeze` dialog) before a llama.cpp load whose
    estimate says it cannot fit the card, only when the Linux kernel's release name says WSL. The question is the server's,
    so it is the same however PROMPIT is started under WSL; nothing in the shell changes for it.
  - **Desktop 0.2.95, no shell change** (`archive/v1319-desktop/`, made by `mk-desktop-1319.cjs` from 0.2.94's; its
    README step also removed a doubled 0.2.93 line that 0.2.94's left under v12.116's label): setup `c2bc7f69`, `.deb`
    `1386946f`, AppImage `db56003c`; dist 51 files; the app manifest 72079ed5 (120 files). Installed 18 November 2026 on
    this PC (from 0.2.94, silent, the app not running; verify OK 120, all 465 marker rows true, settings unchanged) and on
    the **Steam Deck** (hash checked there; the three launchers moved, backups `appimage/launchers-before-0295/`;
    `deck-119.py`, under its own sleep inhibitor that ended with it: v12.119 signed, the laid-out folder OK 51, the
    v12.119 row PASS, every other row PASS (the Gemma fit rows too) but the Nemotron drafter row, which is read only for
    the bench and reads VOID; the engines' settings unchanged (18 keys); the app closed). WSL's release updated to
    v12.119 (verify OK 51, settings unchanged). The Linux VM (`<lan-ip>`) has the `.deb` in `~/Downloads` (hash
    checked there; 0.2.94 installed) for the operator's `sudo apt install`.
- **v12.120 (19 November 2026, on "pulled some cloud changes. GPU fan spinning again. I want you to merge, re-sign, build
  desktop, update everything"): PRs #8-#10. No shell change, no new route, event, port, permission, setting or signed file
  (the signed set stays 120).**
  - **PR #8 (engine):** choosing an engine under PROVIDER no longer starts it; START loads the model. `POST
    /api/stop-all` (STOP ALL) also ends crash recovery (a restart waiting its back-off, or the supervisor's own
    reload while it loads) whatever its `engine` answer; its JSON answer gains `restart_cancelled` (boolean) and the NOTICE
    says "The automatic restart after the crash was cancelled." A shell that reads that answer can ignore the new field.
  - **PR #9 (page):** in split view the tab on top wears `.rt.on.top`, the other `.rt.on.under`; existing tokens only.
    Neutral's bright tab takes `--on-accent` for its icon (the shell paints nothing here).
  - **PR #10 (page):** a reply shaped as a handoff note, and a note PROMPIT wrote itself, draw as a folded HANDOFF NOTE
    card. Display only; nothing saved or sent changes.
  - **Desktop 0.2.96, no shell change** (`archive/v1320-desktop/`, made by `mk-desktop-1320.cjs` from 0.2.95's; the README
    step only inserts the new line before the previous one): setup `640dd476`, `.deb` `ab6bae1c`, AppImage `775699f4`;
    dist 51 files; the app manifest 841d156b (120 files). Installed 19 November 2026 on this PC (from 0.2.95, silent, the
    app not running; verify OK 120, all 468 marker rows true, settings unchanged) and on the **Steam Deck** (hash checked
    there; the three launchers moved, backups `appimage/launchers-before-0296/`; `deck-120.py` under its own inhibitor:
    v12.120 signed, the laid-out folder OK 51, the v12.120 row PASS, the engines' settings unchanged (19 keys), the app
    closed; 46 rows PASS. Two fit rows written for KV QUANT `q8_0` read FAIL because the Deck's KV QUANT is now
    `q8_0/q4_0` (the operator's setting; `q8_0` in the 17 November backup): Gemma 12B 64k needs 8,056 and 32k 7,816 of
    8,513 MiB and is asked nothing, which is right for that cache. The fit code did not change in v12.120.) WSL's release
    updated to v12.120 (verify OK 51, settings unchanged). The Linux VM (`<lan-ip>`) has the `.deb` in `~/Downloads`
    (hash checked there; 0.2.95 installed) for the operator's `sudo apt install`.
- **v12.121 (19 November 2026, on "pulled cloud PRs. You already know the procedure"): PRs #11-#13. No shell change, no new
  route, event, port, permission, setting or signed file (the signed set stays 120).**
  - **PR #11 (page and server):** PRACTICE is gone: `/api/config` no longer has a `practice` field, and a `practice:`
    scaffold is an unknown one (nothing written). A shell that read that field can ignore its absence. PROJECTS' OPEN A
    FOLDER heading is a New folder button that shows or hides the path row; ROLLBACK in HISTORY is a head row and a card
    per point, taking the panel's lower half while it has points (`:has()`, as five rules in `prompit.css` already
    were before it). Existing tokens only; the shell paints nothing here.
  - **PRs #12-#13 (documents):** `THIRD_PARTY_NOTICES.md` grows to about 1 MB (Deno's Rust crates' licence texts) and
    ships in the laid-out folder as before; CREDITS reads it whole (cap 2,000,000 bytes, was 256,000). ACKNOWLEDGEMENTS.md
    gives the Strata line's three projects their own entries.
  - **Desktop 0.2.97, no shell change** (`archive/v1321-desktop/`, made by `mk-desktop-1321.cjs` from 0.2.96's): setup
    `7704c5e5`, `.deb` `ba337019`, AppImage `2961aa8b`; dist 51 files; the app manifest e82eb2b4 (120 files). Installed 19
    November 2026 on this PC (from 0.2.96, silent, the app not running; verify OK 120, every marker row true once the
    v12.82 PRACTICE row was turned into "PRACTICE gone"; settings unchanged) and on the **Steam Deck** (hash checked there;
    the three launchers moved, backups `appimage/launchers-before-0297/`; `deck-121.py` under its own inhibitor: v12.121
    signed, the laid-out folder OK 51, the v12.121 row PASS, 47 rows PASS, none FAIL; the engines' settings unchanged (19
    keys); the app closed). The two plain Gemma fit rows were written with KV QUANT off, not for `q8_0` as the v12.120
    entry said: they are now judged only with KV QUANT off and otherwise reported (the Deck: `q8_0/q4_0`, 64k 8,056 and
    32k 7,816 of 8,545 MiB, nothing asked). WSL's release updated to v12.121 (verify OK 51, settings unchanged). The Ubuntu
    VM (`<lan-ip>`) has the `.deb` in `~/Downloads` (hash checked there; 0.2.96 installed) for the operator's
    `sudo apt install`.
- **v12.122 (19 November 2026, on "pulled cloud PRs. update"): PR #14. No shell change, no new route, event, port,
  permission, setting or signed file (the signed set stays 120).**
  - **Run start lines (server):** a Pump or Prop run's `● sandbox verified` and `● render:` lines are short when every
    wall is on; a wall that is OFF keeps capitals, reason and consequence. The full sandbox line goes to the folder's audit
    log first as a new kind, `sandbox-line` (one line per run). A shell that shows or parses these chat lines should read
    them as text only; nothing in the shell does today.
  - **Page:** THINKING's menu is the five names (what HIGH is on a model is in its ? help); PUMP EFFICIENCY says writes
    (the id `eff-replies` is kept); `.rtabs` 38px. PROJECTS' New folder opens the folder window in one press; the path row
    and its box `new-path` are gone. The window's path line is editable (Enter lists a pasted path through the same
    token-gated listing) and, for PROJECTS only, "Make and open" makes a folder through the existing create path
    (`/api/projects` with `open_existing: false`). Existing tokens only; the shell paints nothing here.
  - **Desktop 0.2.98, no shell change** (`archive/v1322-desktop/`, made by `mk-desktop-1322.cjs` from 0.2.97's): setup
    `18803d9c`, `.deb` `7b103ec6`, AppImage `c0d3ce3d`; dist 51 files; the app manifest ceec48fa (120 files). Two old
    marker rows read code PR #14 replaced (`effortTopIsXhigh`, `const h = llama.highThink;`) and now read what replaced
    it. Installed 19 November 2026 on this PC (from 0.2.97, silent, the app not running; verify OK 120, all 476 marker rows
    true; settings unchanged) and on the **Steam Deck** (hash checked there; the three launchers moved, backups `appimage/launchers-before-0298/`; `deck-122.py` under its own inhibitor: v12.122 signed, the laid-out folder OK 51, the v12.122 row PASS, 50 rows PASS, none FAIL; KV QUANT there now reads `f16`, so the plain Gemma rows were judged, and passed; the engines' settings unchanged (19 keys); the app closed). WSL's release updated to v12.122 (verify OK 51,
    settings unchanged). The Linux VM (`<lan-ip>`, 0.2.97 installed) has the 0.2.98 `.deb` in `~/Downloads` (hash
    checked there) for the operator's `sudo apt install`.
- **v12.123 (20 November 2026, on "merge, resisgn, build desktop, update"): PRs #15, #16, #17, #18, #20 and #21. No shell
  change, no new route, event, port, permission, setting or signed file (the signed set stays 120).**
  - **Server:** `/api/config` (token-gated, read-only) gains one field, `chat_keep: { messages, chars }`: what the server
    keeps of a chat (`CHAT_MAX_MESSAGES` 400, `CHAT_MAX_CHARS` 600,000). A shell that reads `/api/config` may ignore it;
    nothing in the shell reads it today.
  - **Page:** what the operator does at start before the saved settings arrive (a MODE pressed, a folder opened from
    RECENT or New folder, a rail or panel setting, an early Prop engine pick, a SAMPLING control) is kept and saved, not
    undone by the restore; a settings read answered with an HTTP error is said plainly, once per folder, and nothing held
    is written for that folder. A long chat keeps on the page what the server keeps (`trimChat`), with a line about older
    messages once some have left. The chat draws only the turns that changed (`drawChat`); a message's key is its
    sequence number. Existing tokens only; the shell paints nothing here.
  - **Desktop 0.2.99, no shell change** (`archive/v1323-desktop/`, made by `mk-desktop-1323.cjs` from 0.2.98's):
    setup `df66852c`, `.deb` `2980c86c`, AppImage `ecc905f6`; dist 51 files; the app manifest 5d5e7119 (120 files). Four
    new marker rows (version; `samplingRestored` + `uiEarly`; `chat_keep` + `trimChat`; `chatChanged`). Installed 20
    November 2026 on this PC (from 0.2.98, silent, the app not running; verify OK 120, all 479 marker rows true; settings
    unchanged) and on the **Steam Deck** (hash checked there; the three launchers moved, backups
    `appimage/launchers-before-0299/`; `deck-123.py` under its own inhibitor: v12.123 signed, the laid-out folder OK 51,
    the v12.123 row PASS, 51 rows PASS, none FAIL; the engines' settings unchanged (19 keys); the app closed). WSL's
    release updated to v12.123 (verify OK 51, settings unchanged). The Linux VM (`<lan-ip>`, 0.2.98 installed) has
    the 0.2.99 `.deb` in `~/Downloads` (hash checked there) for the operator's `sudo apt install`.
- **v12.124 (21 November 2026, on "pulled, merge, re-sign, build desktop, update all"): PRs #23, #24, #25 and #26. No shell
  change, no new route, event, port, permission, setting or signed file (the signed set stays 120).**
  - **Server (PR #25, Linux only):** with a Pro-Strata whose front end lists `--plan` on its `--help`, the engine side asks
    it (`<front end> --plan` and the launch line, the engines' blanked environment, no stdin, 20 s, output capped) what
    each model takes, before a START, a RESTART's question and for `/api/llama/models`, and runs KV QUANT and CACHE BIAS by
    that answer; a load it would refuse is refused by START in its words. `/api/llama/models`' `strata_kv` and
    `strata_tune` fields keep their shapes; their values now come from that answer where there is one. The Steam Deck's
    shared-memory question (`needs_yes`, `ask`) gains one sentence naming the cache that will run. Nothing new on Windows
    or macOS. A shell that reads these may ignore the change.
  - **Page:** a chat read back before `/api/config` arrives is marked as past the cap once it does (`keepChatAs`); a folder
    field set back to its default before the saved settings arrive is kept; a failure while the saved layout is put back is
    said as itself, on the first folder shown when none is open. Existing tokens only; the shell paints nothing here.
  - **Desktop 0.2.100, no shell change** (`archive/v1324-desktop/`, made by `mk-desktop-1324.cjs` from 0.2.99's):
    setup `a387d0de`, `.deb` `7cdbda6b`, AppImage `386f0cad`; dist 51 files; the app manifest 0fe115f7 (120 files). Five
    new marker rows (version; `strataModelPlanIn` + `strataKvFromPlan`; `strataCacheSaid`; `keepChatAs`; the held fields'
    `last` + `layoutUnsaid`). Installed 21 November 2026 on this PC (from 0.2.99, silent, the app not running; verify OK
    120, all 483 marker rows true; settings unchanged) and on the **Steam Deck** (hash checked there; the three launchers
    moved, backups `appimage/launchers-before-02100/`; `deck-124.py` under its own inhibitor: v12.124 signed, the laid-out
    folder OK 51, both v12.124 rows PASS (one reads the models list's answers from Pro-Strata's `--plan`), 53 rows PASS,
    none FAIL; the engines' settings unchanged (19 keys); the app closed). WSL's release updated to v12.124 (verify OK 51,
    settings unchanged). The Linux VM (`<lan-ip>`, 0.2.99 installed) has the 0.2.100 `.deb` in `~/Downloads` (hash
    checked there) for the operator's `sudo apt install`. Pro-Strata's plan-mode build is installed for the three Linux
    apps (WSL `~/Pro-Strata`, the VM's `~/Pro-Strata`, the Deck's `engine-v`; register 4.6hm).
- **v12.125 (21 November 2026, on "keep the deck awake. I already pulled pro-strata and prompit PRs. For prompit, merge,
  re-sgn, build desktop, update all"): PRs #27 and #28. No shell change, no new route, event, port, permission, setting or
  signed file (the signed set stays 120). Page only.**
  - **Page (PR #28):** PROMPIT's own lines that are not errors and its saved notes, one after another, fold into one slim
    card (a button line: the fold mark, PROMPIT, the first line cut, "N notes"); a click opens it whole. Errors and the
    HANDOFF NOTE card stay outside it, in full. The two-line "see more" of PROMPIT's turns and notes is gone. Drawing only;
    nothing saved, sent or exported changes. Existing tokens only; the shell paints nothing here.
  - **Page (PR #27):** NEW PROP's folder window offers "Make and open": the folder is made by the existing
    `POST /api/projects` (`open_existing` false) with the server's own checks, then the Prop is named as before.
  - **Desktop 0.2.101, no shell change** (`archive/v1325-desktop/`, made by `mk-desktop-1325.cjs` from 0.2.100's):
    setup `ce5baff5`, `.deb` `bd655bcb`, AppImage `1e86d6fe`; dist 51 files; the app manifest f28bf666 (120 files). Three
    new marker rows (version; `pgSync` + `.pgbar`; `dirCanMake`). Installed 21 November 2026 on this PC (from 0.2.100,
    silent, the app not running; verify OK 120, all 485 marker rows true; settings unchanged) and on the **Steam Deck**
    (hash checked there; the three launchers moved, backups `appimage/launchers-before-02101/`; `deck-125.py` under its own
    inhibitor: v12.125 signed, the laid-out folder OK 51, the v12.125 row PASS, 54 rows PASS, none FAIL, 2 VOID; the
    engines' settings unchanged (19 keys); the app closed). WSL's release updated to v12.125 (verify OK 51, its manifest
    equal to main's dist, settings unchanged). The Linux VM (`<lan-ip>`, 0.2.100 installed) has the 0.2.101 `.deb` in
    `~/Downloads` (hash checked there) for the operator's `sudo apt install`. Pro-Strata main 63fd695 (PRs #1 and #2:
    the Windows front end behind `_WIN32`, not built or run on Windows; the tool-call parse-drop log in one line without
    the model's text) is installed for the three Linux apps (WSL `~/Pro-Strata`, the VM's `~/Pro-Strata`, the Deck's
    `engine-v`; register 4.6hn).
- **v12.126 (21 November 2026, on "download toolkit, build, update prompit" and the operator's "Limit 2, Pro-Strata only"):
  Pro-Strata runs on Windows. No shell change, no new route, event, port, permission, setting or signed file (the signed
  set stays 120).**
  - **What the desktop will see:** on Windows, PROVIDER's **Pro-Strata** row is pickable and reads "Pro-Strata (PROMPIT starts it, Linux and
    Windows)" (it was greyed, "not supported on Windows yet (coming soon)"), and ⚙ Engine paths → PRO-STRATA takes the two paths (`unbiased-strata.exe`,
    `strata-poly.exe`). Its pickers list the `.exe` files first. `/api/llama/status`'s `strata.supported` is true on
    Windows; elsewhere than Linux and Windows the problem reads "Pro-Strata runs on Linux and Windows, not on <os>."
  - **The engine's Job Object:** every engine PROMPIT starts on Windows is still in a job that ends it with PROMPIT. The
    job's process limit is 1 for llama-server, the image and video makers, the secondary engines and the meter, as before,
    and **2 for Pro-Strata** (its front end starts its engine). The server now loads its job module before the engine's
    spawn, even on a first start (measured: at a limit of one START was refused at 61 ms, and at 62 ms without the preload,
    the module having been loaded already: it narrows the window, it was not seen to matter).
  - **Stopping:** STOP on Windows ends Pro-Strata's front end outright and its engine with it (its own job and PROMPIT's);
    measured: nothing left 2 s after STOP, and nothing left after PROMPIT's deno was ended with `taskkill /F`.
  - **What the shell does not ship:** Pro-Strata itself. The operator builds it (MSVC 2022, CUDA 12.x, `/Zc:__cplusplus`)
    and puts `cudart64_12.dll`, `cublas64_12.dll`, `cublasLt64_12.dll` beside the programs; the Visual C++ runtime must be
    installed. This PC's build is in `C:\path\to\pro-strata` (Pro-Strata 63fd695).
  - **Page (PRs #29-#31, in this version):** PROMPIT's errors in a row fold into one red line on its rail (the latest
    alert cut to a line, "N alerts"), opened whole on a click; green and red never share one (PR #29). The THINKING pill
    shows the level only; its ? explainer and the `think-tag`, `think-note` and `think-high-cap` elements are gone: what
    it said about the model is the pill's hover, and a warning is also the menu's last line, for a touch screen (PR #30).
    The engine settings' TXT page is in four groups with RESTART and START on its title row; HOW PROMPIT WORKS WITH IT
    folds, and the fold is kept as the UI pref `engine_how_open` (a boolean; the only new stored field) (PR #31). Existing
    tokens only; the shell paints nothing here.
  - **Desktop 0.2.102, no shell change** (`archive/v1326-desktop/`, made by `mk-desktop-1326.cjs` from 0.2.101's):
    setup `ccc2e673`, `.deb` `6bdba492`, AppImage `70962449`; dist 51 files; the app manifest cfda408a (120 files). Three
    new marker rows (version; Pro-Strata's job of two and `programName`; the red line, `effortSays` and `foldEngineHow`),
    and the v12.122 row re-aimed (THINKING's help is gone; it reads `effortHighCap`). Installed 21 November 2026 on this PC
    (from 0.2.101, silent, the app not running; verify OK 120, all 487 marker rows true; settings unchanged) and on the
    **Steam Deck** (hash checked there; the three launchers moved, backups `appimage/launchers-before-02102/`;
    `deck-126.py` under its own inhibitor: v12.126 signed, the v12.126 row PASS, 55 rows PASS, none FAIL, 2 VOID; the
    engines' settings unchanged (19 keys); the app closed). WSL's release updated to v12.126 (verify OK 51, its manifest
    equal to main's dist, settings unchanged). The Linux VM (0.2.101 installed) has the 0.2.102 `.deb` in `~/Downloads`
    (hash checked there) for the operator's `sudo apt install`.
- **22 November 2026 (no PROMPIT version; this file only): the start screen shows the mark alone.** The operator's ask:
  "when starting the app, remove the Prompit wordmark and just use the Prompit face logo in the middle, nothing else",
  and their pick "A. Logo alone, with its brackets". This replaces v12.54's "The wordmark, for the start screen only"
  (marked SUPERSEDED there). **Nothing in PROMPIT's files changes**: no route, event, port, permission, setting or signed
  file (the signed set stays 120; this file is not signed and does not ship), and the page still has no start cover of
  its own (no `#splash`, no `sp-` rules, no letters; the only mark on the page is `#brandmark` in the rail).
  - **What the shell should do (the desktop's own files):** while it waits for the server, the still start screen shows
    the mark and nothing else: the two brackets and the face, centred both ways, in `--accent`, on the ground of the
    last theme the shell saw (`#000000` Void, `#b4b4b8` Neutral; Void the first time). No letters, no text, no other
    element. Still, as v12.54 says: no animation, no script, nothing remote. Its size is the desktop session's pick
    (about 96 px tall in the mock-up). "Nothing at all if the wait is short enough" (v12.54) still stands.
  - **The markup.** The drawing is taken from the shipped `index.html` at build time, as today (the `#brandmark`
    bracket path and the four face shapes), so it cannot differ from the app's icon; this is the shape it must give:

    ```html
    <svg class="mk" viewBox="0 0 64 64" role="img" aria-label="PROMPIT">
      <path class="b" d="M17 7H7V57H17M47 7H57V57H47"/>
      <g transform="translate(9 4.9) scale(1.05)">
        <path class="fs" d="M9 13 h11"/>
        <rect class="f" x="9" y="18" width="10" height="10" rx="1.5"/>
        <circle class="f" cx="33" cy="22.5" r="4.8"/>
        <path class="fs" d="M11 36.5 q11 6 22 -5.5"/>
      </g>
    </svg>
    ```

    with `.b{fill:none;stroke:var(--accent);stroke-width:6;stroke-linecap:butt;stroke-linejoin:miter}`,
    `.f{fill:var(--accent)}`, `.fs{fill:none;stroke:var(--accent);stroke-width:6;stroke-linecap:round;
    stroke-linejoin:round}` (the page's own `.bm-b`, `.bm-f`, `.bm-fs`). `--accent` is `#1fe86a` in Void and `#00362f`
    in Neutral. The page's blink and pointer-following are not carried over: the start screen has no animation and no
    script.
  - **`splashFromMain` after this:** keep taking the mark from the shipped page and `--accent` from main's `:root`; keep
    the build stop for a missing mark or a token other than `--accent`. `--brand` is no longer needed by the start
    screen. `scripts/prepare_test.ts` and `scripts/splash_probe.ts` change with it if they pin the letters or `--brand`.
  - **For the desktop session to confirm:** that its start screen holds nothing but the mark after the change, and
    where its own failure text (the server did not start) is shown, since the start screen carries no status, error,
    port or token text by this contract.
  - **Not verified:** the start screen in WebView2, WebKitGTK or the installed app (it is not built here). The mock-up
    was drawn in headless Chrome only.
- **v12.127 (23 November 2026, on "Cloud PRs arrived too. If ready, you can fetch, merge, re-sign, build desktop, update
  everything"): RAM CACHE, built in WR the same day (the operator: "so shouldn't Prompit have a lever for that for
  Pro-Strata engine?", then "Do these in WR so it goes with the next batch of cloud PRs"), with PRs #32-#37. No shell
  change, no new route, event, port, permission or signed file; one new stored setting.**
  - **PRs #32-#37, for the desktop:** the start screen shows the mark alone (#36, the entry above, the shell's to
    build). The rest asks nothing of the shell: llama.cpp's own web page off on PROMPIT's text engine (`--no-webui` where
    the build lists it, as on every secondary engine), Windows system programs started by full path under `SystemRoot`
    (falling back to `C:\Windows` where the variable is not granted, as `fsutil` always did), STOP ALL ending every
    secondary engine as a backstop, DEPLOY's Tailscale lookup on PATH and the `.exe` only, Copy on every folded action
    line at hover, Slack's own button icon, and unused code removed.
  - **What the desktop will see:** the ENGINE panel's Pro-Strata settings gain a fourth, **RAM CACHE** (`#g-sram`, select
    `#strata-ram`: Auto, off, 2, 4, 6 GiB), shown and dimmed like CACHE BIAS. Existing tokens only; the shell paints nothing.
  - **Settings:** `prompit_state.json` gains `strata_ram` (whole GiB 0-256, null = Auto). For a `strata-poly` engine, a
    stored `strata_options` line that carried `--resident-budget-gib N` has it moved into `strata_ram` when read, as the
    other three, and the engine options now refuse it ("set by PROMPIT from RAM CACHE").
  - **Routes:** `POST /api/llama/strata-tune` takes `ram` ("auto" or a number); `/api/llama/status`'s `strata.tune` has
    `ram`; `/api/llama/models`' `strata_tune` has `ram` (whether a set RAM CACHE would be passed for that model).
  - **What runs:** only for a model Pro-Strata's front end hands to strata (Qwen3.8 Flash-Next), and only through a front
    end whose `--help` lists `--resident-budget-gib` on its `tuning for strata:` line (Pro-Strata's front-end change of 23
    November 2026, uncommitted in `C:\path\to\pro-strata` with the Inkling work, in `frontend/engine_route.hpp`, `frontend/main.cpp`
    and `frontend/tests/route_test.cpp`): `--resident-budget-gib N` after `--`. Auto passes nothing (the front end's own
    2 GiB). A set value for any other model, or through an older front end, is not passed and is said as a notice.
  - **Desktop 0.2.103, no shell change** (`archive/v1327-desktop/`, made by `mk-desktop-1327.cjs` from 0.2.102's):
    setup `d4baf7a0`, `.deb` `170b025f`, AppImage `3bf23ffa`; dist 51 files; the app manifest 4c1b967c (120 files). Three
    new marker rows (version; RAM CACHE's select and its `STRATA_TUNE` entry; `--no-webui`, `windowsTool`, STOP ALL's
    backstop and Slack's icon). Installed 23 November 2026 on this PC (from 0.2.102, silent, the app not running; verify
    OK 120, all 489 marker rows true; settings unchanged) and on the **Steam Deck** (hash checked there; the three launchers
    moved, backups `appimage/launchers-before-02103/`; `deck-127.py` under its own inhibitor: v12.127 signed, the v12.127
    row PASS, 56 rows PASS, none FAIL, 2 VOID; the engines' settings unchanged (20 keys); the app closed). WSL's release
    updated to v12.127 (verify OK 51, its manifest equal to main's dist, settings unchanged). The Linux VM (0.2.102
    installed) has the 0.2.103 `.deb` in `~/Downloads` (hash checked there) for the operator's `sudo apt install`.
    The start screen with the mark alone (PR #36) is NOT in this build: it is the shell's change, not made here.
  - **Pro-Strata on each machine** (`archive/v1327-engines/`): main f47930a + the uncommitted Inkling landing + RAM CACHE's
    front end, every replaced program kept beside it first. This PC `C:\path\to\pro-strata`: the front end (strata-poly was
    already this build). WSL `~/Pro-Strata`: strata-poly and the front end (Flash-Next served, "391"). The VM
    `~/Pro-Strata` (PORTABLE=1, sm_75): both (Inkling served, "391"). The Deck's `engine-v` (whole folder copied to
    `engine-v-before-1327`): both (Qwen3.6, the app's model, served, "391"). Each front end's `--help` lists
    `--resident-budget-gib`, so RAM CACHE reaches strata on every machine; the setting is only passed for Flash-Next.
- **v12.128 (23 November 2026, on "cloud PRs pulled. Keep deck awake, merge, re-sign, build desktop, update everything
  including the vm and deck updates not done"): PRs #38-#41. No shell change, no new route, event, port, permission,
  stored setting or signed file.**
  - **What the desktop will see:** a write's card in Pump and Prop shows green `+N` and red `-N` line counts (the group
    line their sums); an opened card shows the changed lines on red and green, the differing words stronger (#38).
    PROJECTS' New folder and ROSTER's NEW PROP are drawn as a folder (#39). The shared receipt is larger and green: a
    drawn accent tick, 14 px words in the text colour, a quiet accent shade over the ground with a thin accent edge (no
    left rail); centred on the chat column 12 px above its composer, else where it was; "Chat saved" reads "Chat saved to
    History" (#40). PROMPORT's held Prop says "Oops. Sorry." with a drawn face (#41). Existing tokens only; Neutral keeps
    its own toast shadow. The shell paints nothing.
  - **Stored:** a chat transcript's outcomes may carry `d` (`add`, `del`, and for the page alone the bounded, redacted
    `rows` and `cut`). Older transcripts read as before; a long chat drops the views before whole outcomes. Never sent to
    a model.
  - **What runs:** before a whole-file write in Pump or Prop, PROMPIT reads the old file once (`priorText`) through the
    model's own read refusals and the read wall, one at a time; a refused read gives that write no counts. Never charged
    as a reach, never told to the model.
  - **Desktop 0.2.104, no shell change** (`archive/v1328-desktop/`, made by `mk-desktop-1328.cjs` from 0.2.103's):
    setup `7323462d`, `.deb` `46a7acf6`, AppImage `9846d5ad` (the Linux half by `linux-leg.sh` once the Linux VM came
    back); dist 51 files; the app manifest 10e2ff5b (120 files). Three new marker rows (version; #38's bounds,
    `priorFileText` and `DIFF_WORD_CELLS`; #39-#41's button, receipt and words). Installed 23 November 2026 on this PC
    (from 0.2.103, silent, the app not running; verify OK 120, all 491 marker rows true; settings unchanged) and on the
    **Steam Deck** (hash checked there; the three launchers moved, backups `appimage/launchers-before-02104/`;
    `deck-128.py` under its own inhibitor: v12.128 signed, the v12.128 row PASS, 57 rows PASS, none FAIL, 2 VOID; the
    engines' settings unchanged (20 keys); the app closed). WSL's release updated to v12.128 (verify OK 51, its manifest
    equal to main's dist, settings unchanged). The Linux VM (0.2.103 installed) has the 0.2.104 `.deb` in `~/Downloads`
    (hash checked there) for the operator's `sudo apt install`.
- **23 November 2026 (no PROMPIT version yet; PR on `claude/project-thread-5t70ws`): CLI mode is called Pipe.** The
  operator's ask: "replace it across the app where it applies", and their pick "Yes, everywhere listed". Shown words only:
  no route, event, port, permission, setting, stored value or id changes, so nothing migrates and an older PROMPIT reading
  the same settings still works.

  | Was | Is | Id in the page, the settings and the API (unchanged) |
  |---|---|---|
  | CLI | **Pipe** (PIPE where the place is in capitals) | `cli` |

  - **What the desktop will see:** the MODE switch's fourth button and its hidden option say Pipe; its hover text reads
    "Pipe: Your coding CLI". The MODE help, RECENT's heading (`RECENT · PIPE`), the engine chip in that mode, the
    composer's refusal ("Pipe mode runs in the terminal. Nothing was started."), the Guide, the manual and Promport's
    neutral tower (the Pipe tower) say Pipe. Product names ("Codex CLI", "your coding CLI") and SD-CLI keep their words.
  - **For the shell:** nothing to change in the shell itself. A desktop installer text, a store page or the website that
    names "CLI mode" should now say "Pipe mode". The older entries above that name the mode CLI (v12.37's table and
    the entries that speak of the CLI panel, the CLI chip state, the CLI tower) are left as written: they record what was
    true then.
  - **Not verified:** the desktop app, WebView2, WebKitGTK and Windows. The page was checked in headless Chromium only.
- **23 November 2026 (no PROMPIT version yet; PR on `claude/project-thread-5t70ws-agy`, stacked on the Pipe entry above):
  Antigravity replaces the Gemini CLI shortcut.** The operator's ask: "replace the Gemini CLI shortcut with Antigravity
  instead since I think gemini is outdated", and their pick "Replace it (types agy)". No route, event, port or
  permission changes.
  - **What the desktop will see:** the terminal dialog's LAUNCH list offers "Antigravity (types: agy)" where "Gemini CLI
    (types: gemini)" was; the MODE help and the Guide name Antigravity among the four.
  - **Settings:** a folder's `cli` in `prompit_state.json` accepts `agy` beside `claude`, `codex`, `grok` and the old
    `gemini`, which is still kept on read and treated as Google's entry. Nothing migrates by itself: `gemini` becomes `agy`
    only when the operator next presses OK with Antigravity picked. An older PROMPIT drops `agy` as unknown (no error;
    the folder stands on the neutral Pipe tower there until re-picked).
  - **Environment:** terminals lose `AGY_ADC_AUTH` as well, and the engine's children start with it blanked.
  - **For the shell:** nothing to change. Antigravity CLI is the operator's own install; the shell ships nothing for it.
  - **Not verified:** a real Antigravity CLI or sign-in, Windows, the desktop app. The page was checked in headless
    Chromium only.
- **v12.129 (23 November 2026, on "cloud PRs arrived, merge, re-sign, build desktop, update all"): PRs #42-#45, the two
  entries above (Pipe, #42; Antigravity, #43) plus two page fixes. No shell change, no new route, event, port or
  permission; no signed file added. The one stored change is #43's: a folder's `cli` may be `agy`.**
  - **What the desktop will see (#44, #45):** DEPLOY's install status and its re-check button share one row, the button
    at the right edge; where the column cannot leave the words 150 px the button wraps below them, as before. A Pipe
    terminal's 6/8 px margin now sits on the terminal's own element, so the fit add-on no longer counts it as room for
    text: the last line is not cut at the bottom edge and no text runs under the scroll bar.
  - **Desktop 0.2.105, no shell change** (`archive/v1329-desktop/`, made by `mk-desktop-1329.cjs` from 0.2.104's):
    setup `6b235e6b`, `.deb` `d2b2eef4`, AppImage `57e244f6`; dist 51 files; the app manifest e13f625e (120 files). Three
    new marker rows (version; #42-#43's Pipe, Antigravity and `AGY_ADC_AUTH`; #44-#45's two CSS rules). Installed 23
    November 2026 on this PC (from 0.2.104, silent, the app not running; verify OK 120, all 493 marker rows true;
    settings unchanged), on the **Steam Deck** (hash checked there; the three launchers moved, backups
    `appimage/launchers-before-02105/`; `deck-129.py` under its own inhibitor: v12.129 signed, the v12.129 row PASS, 58
    rows PASS, none FAIL, 2 VOID; the engines' settings unchanged (20 keys); the app closed) and WSL's release (verify OK
    51, its manifest equal to main's dist, settings unchanged). The Linux VM (0.2.104 installed) has the 0.2.105 `.deb`
    in `~/Downloads` (hash checked there) for the operator's `sudo apt install`.
  - **Not verified:** the desktop window on any machine (the checks read the served page, the files and the API; nothing
    was clicked), WebView2, WebKitGTK, and a real Antigravity CLI.
- **v12.130 (24 November 2026, on "There are cloud PRs pulled and WR changes too. Check, merge all to main, re-sign", "you
  can build the desktop now. machines idle" and "and update evrything once done"): the plain-English explainer pass (the
  operator's wording, approved by them) and PRs #46-#47. No shell change, no new route, event, port, permission or stored
  value; no signed file added.**
  - **What the desktop will see:** reworded help and explainer texts across the page (the **?** windows, the setup windows,
    the engine settings' notes) and in ACKNOWLEDGEMENTS (its "Reports" heading is now "Bug Reports"). No id, class,
    handler or element changed, so nothing the shell reads moved. A code word in chat text (a path, a symbol, a command the
    model names) sits on a grey chip with plain letters and no green (#47); the help windows' code words keep their green.
    THIRD_PARTY_NOTICES' Deno section is complete (#46), no longer a draft.
  - **For the shell:** nothing to change. A shell that checks words on the page (the install markers) reads three of them
    in their new form: MODE's lead, the two load explainers' exception and DEPLOY's CONNECTORS line.
  - **Desktop 0.2.106, no shell change** (`archive/v1330-desktop/`, made by `mk-desktop-1330.cjs` from 0.2.105's): setup
    `415e86c4`, `.deb` `8fa4ca74`, AppImage `b2a0523f`; dist 51 files; the app manifest e48a2970 (120 files). Three older
    marker rows re-aimed to the new words (v12.41's MODE lead, v12.56's load exception, v12.61's CONNECTORS line) and two
    new ones (the version; the pass and #47's chip). Installed 24 November 2026 on this PC (from 0.2.105, silent, the app
    not running; verify OK 120, all 494 marker rows true; settings unchanged), on the **Steam Deck** (hash checked there; the
    three launchers moved, backups `appimage/launchers-before-02106/`; `deck-130.py` under its own inhibitor: v12.130
    signed, build 3ac5e199 = main's dist, the v12.130 row PASS, 58 rows PASS, 2 VOID, 1 FAIL that is the check's own: its
    v12.104 row looked for the old words "DFlash drafter:", now "DFlash drafter selected:", which main's dist (the same
    build) carries; the row is re-aimed for the next run; the engines' settings unchanged (20 keys); the app closed) and
    WSL's release (verify OK 51, its manifest equal to main's dist, settings unchanged). The Linux VM (0.2.105 installed)
    has the 0.2.106 `.deb` in `~/Downloads` (hash checked there) for the operator's `sudo apt install`.
  - **Not verified:** the desktop window on any machine (the checks read the served page, the files and the API; nothing
    was clicked), WebView2, WebKitGTK.
- **Desktop 0.2.107 (24 November 2026, still PROMPIT v12.130): the start screen shows the mark alone, as asked on 22
  November 2026 ("remove the Prompit wordmark and just use the Prompit face logo in the middle, nothing else"; the pick "A.
  Logo alone, with its brackets").** That entry changed only this file; the shell's template `ui/splash.html` (12 October)
  still drew the letters until now. `ui/splash.html`: one `<svg class="wm" viewBox="0 0 64 64">` holding `<g class="bm">`
  with main's own mark, 96 px, no letters, no text; still no script, nothing remote, no animation. `scripts/prepare_test.ts`
  asserts the 64 x 64 box, no letters and nothing else on the screen (seen to fail with the old template, with a letter put
  back, and with a text paragraph added); `scripts/splash_probe.ts` expects no letters. Built: setup `ac8b4034`, `.deb`
  `d10fc12e`, AppImage `86f9f7a7`; both built start screens hold the 64 x 64 box and no letters. The **Steam Deck** on
  0.2.107 (`deck-130b.py`: v12.130 signed, 59 PASS, 0 FAIL, 2 VOID; the v12.104 row re-aimed, now PASS); the VM's `.deb`
  in `~/Downloads`. **Not verified:** the start screen in a real window on any machine.
- **v12.131 (24 November 2026, on "Do this first. pulled cloud PRs. Merge, re-sign, build desktop, update all"): PRs
  #48-#51. Page-side only: no shell change, no new route, event, port, permission or stored value; no signed file added.**
  - **What the desktop will see:** a `.md` file opened in PREVIEW is drawn by the app page itself (the frame is blanked and
    hidden, then shown again for any other file; the preview server and the frame's sandbox are unchanged), and a click
    in the tree opens HTML and Markdown in the Preview. The dot of PROMPIT's own " · " separators is green (a `.sepdot`
    span; the text is the same characters). The Pipe terminal has the chat's ▲/▼ pair, bottom right, only when it has
    history. Engine settings' yellow "restart to apply" shows only while a change waits.
  - **For the shell:** nothing to change. A shell that reads words off the page (the install markers) reads the same
    characters: the green dot is a span around the same "·".
- **Desktop 0.2.108 (24 November 2026, PROMPIT v12.131): built and installed; no shell change.** Setup `ce66e7cd`, `.deb`
  `ef09fd9b`, AppImage `49ab9c6d`, app manifest `38edca17`. This PC (495 marker rows true, settings unchanged), the Steam
  Deck (`deck-131.py`: 60 PASS, 0 FAIL, 2 VOID) and WSL's release on v12.131; the VM's `.deb` in `~/Downloads`.
  **Not verified:** the Markdown Preview, the green dots and the Pipe jump pair in a real desktop window.
- **v12.132 (25 November 2026, on "cloud PRs pulled. There are also some changes in WR. Ccheck, re-sign, merge, build
  desktop, update everything"): Inkling 2's drafter on Pro-Strata (WR, the Inkling 2 work: "full support for it, like the
  Dflash drafter, full KV cache suite support, vision/images, MTP, bias") and PRs #52-#55. Server and page; no shell
  change, no new route, event, port, permission, setting or signed file.**
  - **Server:** Pro-Strata's `--plan` answer may carry a new line, `plan: draft dflash` (the Pro-Strata `inkling/full`
    build says it for Inkling 2). Where it does, DECODING's Draft model passes `--draft-model <models folder>\<file>` to
    strata-poly, only for a file whose own header says `dflash` and as wide as the model; otherwise START refuses as
    before. Older builds never print the line, so nothing changes for them: the refusal is v12.131's byte for byte (a test
    holds it). KV QUANT and CACHE BIAS read Inkling's plan with the code already there (no change). No machine's installed
    Pro-Strata build prints the line yet.
  - **Page:** the draft picker shows under Pro-Strata when DECODING is Draft model; the line under DECODING says when it
    works. PRs #52-#55: in Pipe the chip names the CLI of the session on screen (not the folder's last LAUNCH pick) and
    hides the engine's state word and dot; a session opened with a known CLI makes it the folder's remembered CLI, so
    Promport moves the folder to that CLI's tower; a run's report line beside the face (a "● " step) is grey; Engine
    settings' Engine paths sits on the title row beside RESTART and START, and the foot shows only with END ORPHANED
    ENGINE.
  - **For the shell:** nothing to change. The install markers gain one row for `plan: draft dflash` / `strataPlan`'s
    draft branch and the PRs' markers.
- **Desktop 0.2.109 (25 November 2026, PROMPIT v12.132): built and installed; no shell change.** Setup `b759c31f`, `.deb`
  `3e1dc144`, AppImage `3d72db0c`, app manifest `8f726aa4`. This PC (496 marker rows true, settings unchanged), the Steam
  Deck (`deck-132.py`: 61 PASS, 0 FAIL, 2 VOID) and WSL's release on v12.132; the VM's `.deb` in `~/Downloads`.
  **Not verified:** the Pipe chip, Promport's CLI, the grey report line, Engine paths on the title row and the Draft model
  picker in a real desktop window; no installed Pro-Strata build prints the draft line yet.
- **v12.133 (26 November 2026, on "PRs pulled. Merge along with changes in WR, re-sign, build desktop, update all"): PRs
  #56-#60. Seven new signed modules (127 signed files, was 120); four of them are REQUIRED children the server starts as
  their own processes (`prompit_unpack.ts`, `prompit_apply.ts`, `prompit_enginefetch.ts`, `prompit_engineunpack.ts`), so
  an install that lays the release down without them fails its start-up check. The packager's lists name them (VERBATIM),
  and a release also carries a generated, signed `prompit_version.txt` (IF_PRESENT).**
  - **#56 chat:** a text selection in the chat survives every redraw. Page only.
  - **#57 courier:** on a signed install whose start-up check passed (never with `--unsigned`), a courier whose code is
    older than this PROMPIT is updated at start-up, once, by the same copy and restart as DEPLOY's "update code", and only
    when the new launcher allows no address the launcher on disk does not (a hand-edited run line counts as different):
    otherwise it waits for the operator's press and DEPLOY names the addresses. Read from the code, not seen: a desktop
    start is such a start (signed, its check passed), so the desktop app's courier should be updated by its own first
    start after this build.
  - **#58 Update from a file (UPDATES, the rail's last item):** refused on a desktop-started PROMPIT ("Updates come with a
    new installer", `TOKEN_HANDED_IN`); the window says so. The apply runs only from `prompit.bat` / `prompit.sh`, which the
    shell does not run, so nothing in the shell takes part. `.prompit_update/` and `.prompit_previous/` are never shipped.
  - **#59 engine:** llama.cpp's three newer one-way switches are blanked in the engine's environment
    (`LLAMA_ARG_ALLOW_UNAUTHENTICATED_TOOLS`, `LLAMA_ARG_MEDIA_ALLOW_PRIVATE_URLS`,
    `LLAMA_ARG_UI_MCP_PROXY_ALLOW_PRIVATE_URLS`) and `--no-ui-mcp-proxy` is passed where `--help` lists it.
  - **#60 engine Download:** a llama.cpp build (b12611) from the PROVIDER menu's icon, the fourth way out of the machine
    (CLAUDE.md §0.4): only the fetch child, to `github.com:443` and `release-assets.githubusercontent.com:443`, one press and
    one OK at a time. Builds go to `%LOCALAPPDATA%\PROMPIT\engines` (`~/.local/share/prompit/engines` on Linux), read
    through `readEnvVar`'s child where the launch does not grant the variable (the shell's `--allow-env` is unchanged).
    Not offered on the Steam Deck. The server's own `--allow-net` stays loopback only, so the shell's launch line does
    not change. **In the desktop app the Download is refused every time (read from the code, not run):** `enginesDir()`
    refuses an engines folder inside PROMPIT's own folder, and the Windows install IS `%LOCALAPPDATA%\PROMPIT`, so
    `%LOCALAPPDATA%\PROMPIT\engines` is inside it ("The engines folder would be inside PROMPIT's own folder"). On Linux
    the `.deb` runs from `~/.local/share/PROMPIT` and the folder is `~/.local/share/prompit/engines`, a different folder,
    but the check compares both lower-cased, so it is refused there too. Not changed at this merge: where a desktop's
    engines should live is the operator's call.
  - **For the shell, one build fix:** `prompit.bat` now has three `deno run` lines (the applier's two, then the server's),
    and `prepare.ts`'s `launchArgsFromBat` refused anything but one, so the 0.2.110 build stopped there. It now counts
    only the `deno run` lines that name `prompit_server.ts`, still exactly one; a test (`v12.133: the update applier's
    'deno run' lines are not the launch line`) was seen to fail with the old filter, and so did the real-bat test.
    `prompit.sh`'s applier lines are not `exec "$DENO" run` lines, so `launchArgsFromSh` needed nothing.
  - **For the shell:** no launch-line change. `prepare.ts` takes the app from the signed source, so the seven new modules
    are laid down with it (checked at the build). `prompit_version.txt` is a release file (the packager writes it into
    dist), IF_PRESENT, and only Update from a file reads it, which the desktop refuses. The install markers gain rows for
    the PRs.
- **Desktop 0.2.110 (26 November 2026, PROMPIT v12.133): built and installed; two shell changes.** The window buttons
  take the theme only from PROMPIT's own page once it has loaded (`titlebar.rs`, `titlebar_linux.rs`, `main.rs`: the
  Neutral cold start that left them black), and `prepare.ts`'s launch-line fix above. Setup `1d30b60f`, `.deb`
  `c02deb86`, AppImage `1d138eac`, app manifest `4037f51b` (136 files from the signed source). This PC (497 marker rows
  true, settings unchanged), WSL's release on v12.133 (56 signed files, settings unchanged) and the Steam Deck
  (`deck-133.py`: 61 PASS, 2 VOID, 1 FAIL that is the check's own stale count: it wanted "OK: 51 file(s)" and the
  laid-out folder said "OK: 56 file(s)", the four children and the version file being new; the script now says 56);
  the VM's `.deb` in `~/Downloads` (0.2.108 installed there).
  **Not verified:** the window buttons on a cold start in Neutral, the chat selection, UPDATES' refusal and the PROVIDER
  menu's Download icon in a real desktop window; a real Download on Windows; the courier's start-up update on an
  installed desktop app.
- **v12.134 (26 November 2026, on "pulled PRs. Merge, re-sign, build desktop, update everything"): PRs #61-#63 and
  #65-#67. Page and server; no shell change, no new route, port, permission, module or signed file (127 still).**
  - **#61:** a Prop's task box has TEMPLATES beside WHEN, which fills it with one of three tasks. Page only.
  - **#62:** "AT ONCE ON vLLM" is named "vLLM PARALLEL TASKS". Words only.
  - **#63:** a Prop's daily token ceiling goes up to 10B (`PROP_CEILING_MAX_M` 50 -> 10,000, in millions) on a
    stepped slider.
  - **#65:** a Prop profile may run on Pro-Strata with its own KV QUANT and the four Pro-Strata settings (`strataSet`,
    stored with the profile); a start without one reads the ENGINE panel's as before (`strataKvOf`,
    `strataTuneOfOpts`).
  - **#66:** `SECURITY.md` at the repository's top (private reporting). Not in the app folder, not shipped.
  - **#67:** a selected row is a grey shade, not a green edge (tokens only, §0.7).
  - **For the shell:** nothing to change. The install markers gain a row for the PRs.
- **Desktop 0.2.111 (26 November 2026, PROMPIT v12.134): built and installed; no shell change.** Setup `b620e0a9`,
  `.deb` `0a60e136`, AppImage `4fae4887`, app manifest `6761a70b` (136 files from the signed source). This PC (498
  marker rows true, settings unchanged), WSL's release on v12.134 (56 signed files, settings unchanged) and the Steam Deck
  (`deck-134.py`: 63 PASS, 2 VOID, 0 FAIL); the VM's `.deb` in `~/Downloads` (0.2.110 installed there).
  **Not verified:** TEMPLATES, the 10B ceiling slider, a Prop profile on Pro-Strata and the grey selected rows in a real
  desktop window.
- **v12.135 (26 November 2026, on "Resolve conflict, merge, re-sign, build desktop, update all"): PRs #68-#72. Page,
  words and one stored setting; no new route, port, permission, module or signed file (127 still).** Main had v12.134's
  re-sign uncommitted when these were merged on GitHub: it was stashed, main fast-forwarded, and popped back (the
  contract merged by itself: #70's paragraph above, v12.134's entries here).
  - **#68:** the DISCORD window's channel choice reads "This channel is for", with plainer words. Stored values unchanged.
  - **#69:** in Neutral, the engine profile IN USE is filled with the selected-row grey. Void unchanged.
  - **#70:** a window open over the page leaves the title-bar row undimmed in the desktop app (see "A window open over
    the page (v12.135)" above). The shell needs no change.
  - **#71:** ROLLBACK shows only under HISTORY, in every mode; PROPS > FILES and PROMPORT's files view no longer show it.
  - **#72:** the DISCORD window keeps an optional Application ID (17 to 20 digits, refused otherwise, stored with the
    non-secret Discord settings as `connectors.discord.app_id`, never in the courier's settings) and shows the bot's
    invite link built from it as text to copy. PROMPIT opens and contacts nothing. Connector guides' words.
  - **For the shell:** nothing to change. The install markers gain a row for the PRs.
- **Desktop 0.2.112 (26 November 2026, PROMPIT v12.135): built and installed; no shell change.** Setup `f17f757e`,
  `.deb` `418c85b2`, AppImage `6f9650d1`, app manifest `7af64d9a` (136 files from the signed source). This PC (499
  marker rows true, settings unchanged), WSL's release on v12.135 (56 signed files, settings unchanged) and the Steam Deck
  (`deck-135.py`: 64 PASS, 2 VOID, 0 FAIL); the VM's `.deb` in `~/Downloads` (0.2.111 installed there).
  **Not verified:** the title bar under an open window, the Discord invite link and ROLLBACK under HISTORY in a real
  desktop window.
- **v12.136 (27 November 2026, on "Merge PRs and WR fixes, then re-sign, build desktop, update all"): PRs #73-#75 and
  local fixes. No new route, port, permission, module or signed file (127 still); the courier's code changes.**
  - **#73:** the Discord guide's "Invite the bot" step covers a private channel (the bot added to the channel's own
    permissions; without it Discord answers 50001). Words only.
  - **#74:** PROMPIT's answers in Slack name the "!" command forms (Slack keeps "/" for its own slash commands); Discord
    and Telegram keep "/". Parsing unchanged.
  - **#75:** Slack gets Show progress: the courier adds the seen mark (`reactions.add`) and one status line per task,
    edited in place (`chat.update`), on `slack.com:443` as before. The Slack app's manifest gains the
    `reactions:write` scope; an app not updated keeps working and the missing mark is reported.
  - **Local fixes** (found uncommitted in main): a scoped child that is killed or exits releases its Job Object at once
    and its pipes are cancelled shortly after, and its stdin is written while its output drains (`spawnScoped`,
    `drainCapped`); the 8.3-name lookup for a script's deny list has a 15 s limit and follows STOP, and fails closed
    (`denySpellings`); EMB's requests follow an indexing deadline (`embedRequestTimeout`); a run's step list gains
    timed lines for each step's dispatch, parse, sandbox, test, tool, render, code check and handoff.
  - **For the shell:** nothing to change. The courier the desktop installs is updated at its next start (v12.133's
    start-up update on a signed install). The install markers gain a row.
- **Desktop 0.2.113 (27 November 2026, PROMPIT v12.136): built and installed; no shell change.** Setup `715bbeca`,
  `.deb` `e48e5b0f`, AppImage `4763b6a4`, app manifest `5f0efb70` (136 files from the signed source). This PC (500
  marker rows true, settings unchanged), WSL's release on v12.136 (56 signed files, settings unchanged) and the Steam Deck
  (`deck-136.py`: 65 PASS, 2 VOID, 0 FAIL); the VM's `.deb` in `~/Downloads` (0.2.111 installed there).
  **Not verified:** Slack Show progress, the timed step lines and the new timeouts in a real
  desktop window.
- **v12.137 (27 November 2026, on "Review WR diff from [main], apply any fixes if any, merge, re-sign, then build
  desktop and update everything"): Issue Desk UX overhaul, testing override, likely-file hints, duplicate suggestions,
  and Sort now. One new route (`POST /api/issues/sort-now`, token/Origin/body-limit gated), one new alert kind
  (`issues-limit-off`), no new port, permission, module or signed file (127 still); the courier's code changes.**
  - **Issue Desk UX & Discord setup:** monochrome summary card with one-click agent prompt / folder path copy,
    collapsible Desk details, five tabs (Bugs, Needs review, Requests, All tickets with filter/search, Closed),
    recurrence ranking matching `DIGEST.md`, Pin/Promote/Unpin, collapsible Discord anti-spam limits, and
    agent-agnostic digest pickup steps.
  - **Testing override (`per_author_day: 0`):** disables the per-person 24-hour cap while keeping the channel daily
    cap and queue cap; audited, raises one `issues-limit-off` phone alert, and shows a `TESTING` banner in ISSUES.
  - **Backend sorting & digest helpers:** deterministic read-only `issueLikelyFiles` path hints in `DIGEST.md`
    (obeying `safeTarget`, sensitive/binary/rules/`deny-read`/`canary` fences, walked once per digest pass);
    blank `steps`/`error` backfill on non-security duplicate joins and merges; `issueDuplicateHints` +
    `dismiss-dup` action; and `POST /api/issues/sort-now` to clear backoff, optionally requeue held tickets, and
    wake the project's Prop.
  - **For the shell:** nothing to change. The courier the desktop installs is updated at its next start (v12.133's
    start-up update on a signed install). The install markers gain a row.
- **Desktop 0.2.114 (27 November 2026, PROMPIT v12.137): built and deployed to WSL, Deck, and VM; no shell change.**
  Setup `2e974bd7`, `.deb` `6da13291`, AppImage `04ae2173`, app manifest `43b53b31` (136 files from the signed
  source; installer list 141 files, same set; desktop tests 24/0, 15/0, Rust 34/0). WSL's release updated to v12.137
  (56 signed files, settings unchanged), Steam Deck updated and verified (`deck-137.py`: 66 PASS, 2 VOID, 0 FAIL,
  3 launchers repointed, 21 engine settings unchanged, app closed), and the VM's `.deb` copied and hash-verified in
  `~/Downloads` (0.2.113 installed there for the operator's `apt install`). This PC's install was left untouched on
  0.2.113 at the operator's request (deferred to another session via `pc-install02114.ps1`, as this session ran inside
  `PROMPIT.exe`'s Pipe terminal).
  **Not verified:** the Issue Desk UI redesign, `TESTING` banner, duplicate suggestions, `Sort now`, `DIGEST.md`
  likely-file hints, and live Discord courier pickup in a real desktop window; Windows PC installer run (deferred).
- **v12.138: PRs #76-#81. No new route, port, permission, module, network destination or signed file (127 still);
  the courier's code changes.**
  - **Image tool:** the IMAGES note, the make_image tool and the image refusals offer `.jpg` (and `.png` at small
    sizes), never `.webp`, because some vision engines cannot decode WebP when a model views its own picture. A
    `.webp` name is still taken.
  - **Preview:** a press outside the open preview drawer closes it, as X does (`closePreview`); presses inside the
    drawer or in a window, menu or toast above it keep it open.
  - **nvidia-smi on Windows** is started by its full path (System32, else the older NVSMI folder under Program Files),
    never by a PATH search: the free-VRAM query, the RESOURCES meter and the engine Download's card. Linux unchanged.
  - **Chat:** every block the server runs is drawn as an action row, read the way `parseActions` reads a fence line
    (`image:` and `video:` rows show the size); a label after a space is no verb. Picking a vision file in the
    ENGINE popover or a profile turns SHOW RENDERS on there.
  - **Prop strip:** the Prop's face or name under CHAT opens a menu of every Prop; picking one opens its folder as its
    ROSTER card does, starting and stopping nothing. The rail's UPDATES icon is a circling arrow up.
  - **Issue desk, private tickets:** a switch per desk, off until ticked. When on, a ticket the desk takes opens a
    direct message with the person, is filed and is taken down from the channel; its receipt, notes and follow-ups go
    through that conversation. Whether refused tickets are taken down too is the operator's pick. Someone who does
    not accept direct messages gets one fixed note a day in the channel and is not filed. While a desk is private its
    invite link asks for Manage Messages. Same Discord host as before.
  - **For the shell:** nothing to change. The courier the desktop installs is updated at its next start (v12.133's
    start-up update on a signed install). The install markers gain a row.
- **Desktop 0.2.115 (PROMPIT v12.138): no shell change.** Setup `2b27eddd`, `.deb` `842014b4`, AppImage `8c17c486`,
  app manifest `29417138` (136 files from the signed source; installer list 141 files; desktop tests 24/0, 15/0,
  Rust 34/0). The install markers gain one row (502).
- **v0.1.0: PRs #82-#89. No new route, port, permission, module, network destination or signed file (127 still);
  the courier's code changes (`DISCORD_USER_AGENT` 0.1.0).**
  - **AUD voice encoders (#82):** `zonos3_spkenc`, `voxcpm2_spkenc`, `fish_s2_spkenc` and `chatterbox_spkenc`
    added to `AUDIO_VOICE_ENCODERS` so the AUD encoder picker and vision list leave them out.
  - **Patch refusal kinds (#83):** the loop protocol's quoted-hunk example and native `patch_text` description
    teach old lines as copied, not typed (same length, hash re-pinned); `patch-refused` audit lines gain a
    measured-only `kind:` word (`quoteMissKind`, `badPatchKind`), with nothing new applied and no text leaked.
  - **Stop confirm (#85):** "Stop the engine too" passes `danger: true` so it wears the red Stop everything style.
  - **Pipe jump pair (#86):** for live LAUNCH-list coding CLIs on the alternate screen, the ▲/▼ pair shows both
    buttons lit and sends one Page Up (`ESC[5~`) or Page Down (`ESC[6~`) per click through the terminal's input.
  - **CRITICAL PASSES (#87):** selector (0, 1, 2; default 2, default 0 since "Engine: Critical passes are opt-in") in ENGINE settings and every engine profile, clamped
    in `sanitizeSampling`, `criticalPassCap` and `runLoopCore`, never sent to an engine; the budget audit line ends
    with `critical passes up to N`.
  - **Public release prep (#84, #88, #89):** personal setup details and handles replaced with neutral placeholders
    across docs, comments, tests and `.bat` defaults; `PROMPIT_VERSION` reset to `v0.1.0` (first public release;
    v12.x installs need one fresh install because Update from a file reads v0.1.0 as older).
  - **For the shell:** nothing to change. The courier the desktop installs is updated at its next start (v12.133's
    start-up update on a signed install).
- **Desktop 0.1.0 (PROMPIT v0.1.0): no shell change; version reset from 0.2.115 to 0.1.0; built distributable.**
  Setup `91013f63`, `.deb` `813ed318`, AppImage `7200f0c0`, app manifest `6dd64ba3` (136 files from the signed
  source; installer list 141 files, same set; desktop tests 24/0, 15/0, Rust 34/0).
- **v0.1.1: PRs #1-#5. One new signed server module (`prompit_updaterepo.ts`, bundled into `prompit_server.js`,
  BUILD_ONLY); no new shipped file, port or permission; no new network destination: Check for updates (#3) is a second
  mode of the engine Download's child `prompit_enginefetch.ts`, same two hosts (`github.com:443`,
  `release-assets.githubusercontent.com:443`). The courier's code changes (`DISCORD_USER_AGENT` 0.1.1).**
  - **On a desktop-started PROMPIT (`TOKEN_HANDED_IN`) the desktop app fetches its new installer** (Updates: Desktop app
    fetches new installers). Update from a file, Go back and the `.tar.gz` download stay refused there: the shell owns
    the program files. Check for updates, the daily check (off by default, a check only), the dot and Got it work when
    the install's signature check passed, a release key is pinned and `--unsigned` was not passed (the source-copy check
    does not apply: the Windows desktop app runs `prompit_server.ts`). **Download installer vX.Y.Z** fetches
    `SHA256SUMS`, `SHA256SUMS.sig` and `PROMPIT-<N.N.N>-setup.exe` (Windows) or `prompit_<N.N.N>_amd64.deb` (Linux)
    through the same child and hosts; the `.sig` must verify under the pinned release key (`signing_fingerprint`, not
    the seal key), the installer's SHA-256 must match its one line, and the version must be newer. Only then is it saved
    in the operator's Downloads folder (never over another file), and **Show the installer** opens that folder through
    DEPLOY's existing open (Explorer on Windows, xdg-open on Linux). PROMPIT never starts the installer and never runs
    sudo. Where the install is refused, the top line gives the reason and the daily row is hidden. No new route, port,
    permission, state field or shipped file; `POST /api/update/repo/status` gains `installer` and `saved`, and
    `POST /api/update/status` gains `installer`. Each release now attaches `SHA256SUMS.sig`
    (`prompit_package.ts sums <folder> [key]`).
  - New routes `POST /api/update/repo/{status,consent,check,daily,download}`, behind the token like every `/api` route.
    New state field `update_repo` (only when set). New socket event `UPDATE_FOUND`.
  - **The Linux archive's default name** (`prompit_package.ts linux-archive` with no output path) is now
    `prompit-<N.N.N>-linux.tar.gz`, from the release's signed `prompit_version.txt`, not `prompit-linux.tar.gz`. A desktop
    build script that reads `inputs/prompit-linux.tar.gz` must name the archive it builds, or read the new name.
  - **Page and loop only (#1, #2, #4, #5):** PROMPIT's own chat cards wear a grey frame (#1); a saved Pump or Prop chat
    keeps its THINKING card after the run (#2); a Pump step whose engine reported output that never arrived says so
    (`output-lost`, display and record only, #4); Inkling's glued patch fences and bare read calls are taken (#5).
  - **For the shell:** nothing to change. The desktop side confirms two things on the PC: the setup file updates an
    existing install in place and keeps the stores beside it; and after `apt install` of a newer `.deb`, the shell's
    `install_linux.rs` copies the new files to `~/.local/share/PROMPIT` at the next start.
- **v0.1.11: PRs #9-#14 and the review's fixes. No new route for the shell to handle, no new port, permission, shipped
  file or network destination. The courier's code changes (`DISCORD_USER_AGENT` 0.1.11, and its own changes in
  `courier/courier.ts`).**
  - New token-gated route `POST /api/audio/speakfile` (AUD: a SPEAK button on an open .txt or .md file, and a speak
    tool for Pump and Prop behind its own tick, off by default), behind the token like every `/api` route.
  - Sandbox and record hardening (audit waves A to C): generated folders walked for links and credential names, `.git`
    kept from scripts, Windows short names under a non-ASCII path, a tool's other files sealed, the alert chain checks;
    both watchdogs (`deploy/watchdog.ps1`, `deploy/watchdog.sh`) check the lock's port and command line and never
    restart beside a held port.
  - **For the shell:** nothing to change.
- **v0.1.111: PRs #15–#22 and the review's fixes. No new route for the shell to handle, no new port, permission,
  shipped file or network destination. The courier's code changes (`DISCORD_USER_AGENT` 0.1.111).**
  - **Shared memory (Linux `amd-shared`):** START and RESTART answer 400 (no `needs_yes`, no **Load it anyway?**)
    for a llama.cpp load whose own fit figures exceed the free shared memory; RESTART refuses before stopping the
    running engine. `POST /api/llama/fit` may carry `llamaNeedMib`, `overFree` and `fitNgl`, and the ENGINE panel
    offers a **GPU LAYERS N** press beside **CTX** and **KV QUANT**. A Pro-Strata load with a reserve of 2 GB or
    more starts without asking. Windows, NVIDIA and WSL are unchanged.
  - **Engine & requests:** THINKING reads `chat_template_caps.reasoning_effort_levels` (minus
    `reasoning_effort_rejected`) from `/props`, sends only supported levels, and lists only the loaded model's steps
    in the menu and profile editor. Pro-Strata is never offered native tool schemas (`engineHoldsToolCalls`); runs
    on it use fences.
  - **Pump, menus & perf:** empty ranged patches are refused and the safe quoted delete is taught in the prompt;
    picker menus stay open while runs scroll chat, steps or shell; headless render reports carry the first 3
    `console.error` messages (160 chars, surrogate-safe) on the main shot; GGUF headers scan through a 128 KiB
    window, `verify()` hashes 8 files concurrently, and WebSocket clients more than 64 MiB behind are closed with
    code 4008.
  - **For the shell:** nothing to change.
- **Next version: "Prop: Record a page as a GIF". No new route, port or network destination. Two new shipped files:
  `prompit_gif.ts` (a server module, in `INTEGRITY_SERVER_MODULES`) and `prompit_gifwriter.ts` (a child, in
  `INTEGRITY_REQUIRED` and the package list). The courier's code changes (`courier/images.ts`, `courier/outbox.ts`).**
  - An outbox request may carry `"gif": "<page>.html"`. When a step writes it, PROMPIT records the page through the
    existing headless render (`renderPageAt`, same flags and walls; 24 runs at a 480x360 window with the virtual-time
    budget set to each frame's time and a seeded `Math.random`/`crypto.getRandomValues` shim in those runs only).
  - The frames are turned into a GIF by a new child, started like the unpacking child:
    `deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=<frames folder>
    --allow-write=<the GIF file> prompit_gifwriter.ts`, stdin null, capped output, 2-minute timeout. It imports nothing.
  - Recordings live in the loop store, `.prompit_loop/<project>/gif/`, never in a project; swept with their request and
    after 7 days.
  - **For the shell:** nothing to change, as long as the desktop build ships every file the package list names (the new
    child included). On Windows the recording runs under the Low-integrity render; its time per frame there is still
    to be measured.
- **Next version: "Prop: Take Word and PowerPoint files in". No new route, port, network destination or permission. One
  new shipped file: `courier/office.ts` (courier code: copied by **set up** and **update code**, in the code digest, the
  package list and the signed set under `courier/`). Every courier needs UPDATE CODE.**
  - With Files on, a `.docx` or `.pptx` from someone who may instruct a Prop is read in the courier, in memory, up to
    20 MiB; only its words are written, as `<message id>-f<n>.txt` beside the message. The courier's run line is
    unchanged.
  - **For the shell:** nothing to change, as long as the desktop build ships every file the package list names.
- **Next version: "Engine: Critical passes are opt-in". No new route, port, network destination, file or permission. The
  courier's code changes (`courier/courier.ts`: words for one new alert kind), so every courier needs UPDATE CODE for
  the phone to word it.**
  - CRITICAL PASSES defaults to 0 (`CRITICAL_PASSES_DEFAULT` in `prompit_config.ts`); `LOOP_MAX_REVIEW_ROUNDS` stays 2,
    the selector's top. Every fallback (a fresh state, a missing or bad value, a run given none) reads 0.
  - One time, at the first start after the update: a saved `critical_passes` of 2 in `sampling` and in each engine
    profile is set to 0, the state is stamped `critical_passes_reset: 1`, and one `critical-passes-reset` alert (info)
    and one `critical-passes` audit line say where. A 1 or 0 is kept; a 2 picked afterwards is kept.
  - **For the shell:** nothing to change.
- **Next version: "Updates: Desktop app installs its own update". One new route (`POST /api/update/repo/install`, the
  operator's page only, behind the token, Host and Origin checks like `/api/update/close`), one new argument
  (`--shell-update`), no new port, network destination, file or permission.**
  - With `--shell-update` the button reads "Update to v…"; the checked installer is kept in
    `.prompit_update/installer/`; one confirm ("UPDATE TO v…", drawn as "Close PROMPIT now" with its two colours swapped), refused while a run, a Prop
    task or an image is going. Windows: the marker `shell_update.json`, then PROMPIT closes and the shell starts the
    installer. Linux: `pkexec /bin/sh -c '<one fixed script>' prompit-update <.deb> <sha256>`, 10-minute limit; exit 0
    writes a `restart` marker and closes.
  - **For the shell:** everything under "Self-install (`--shell-update`)" (§5), then pass the argument. Until then
    nothing changes.
- **v0.2.0: PRs #23-#47 (the "Next version" entries above), connector hardening, Media & PDF Waves 0-3, and "Connectors: Every file goes where its reply goes". One new preview viewer route (`/_pdfview/` on the preview origin, never the app origin), no new port, network destination or server permission; new signed shipped files (`prompit_pdf.mjs`, `prompit_pdf_worker.mjs`, `PDFJS_LICENSE.txt`, `prompit_pdfread.ts`, `prompit_pdfedit.ts`, `prompit_dataquery.ts`, `prompit_archive.ts`, `prompit_docread.ts`, `prompit_imageinfo.ts`) and bundled server modules. The courier's code changes (`DISCORD_USER_AGENT` 0.2.0, PDF/XLSX/MP4/image-metadata support under `courier/`), so every courier needs UPDATE CODE (a signed install does it at its next start, as before).**
  - **Every file goes where its reply goes:** a reply's picture (or GIF), video, file (text, zip, speech, Word or
    PowerPoint) and page now goes the way the reply goes: where that connector's replies go without approval (no link in
    the words, within the daily count) and its Images, Videos or Files tick is on, it goes unseen; everything else waits
    in OUTBOX as before. Approval stays ticked and the three ticks stay off by default. `images_auto` (v12.54's second
    box under Images) is gone: dropped from `prompit_state.json` when it is read and no longer written to the courier's
    `connectors.json`. A video by the rule is read whole through the reader (in pieces), frozen in `<courier>/outbox-videos/`
    and ticketed in `<courier>/outbox-videos/by-rule/` (cleared an hour after its request has gone). A courier on older
    code leaves a picture, video or page that would go by the rule waiting in OUTBOX, and PROMPIT says to press update code.
  - **Connectors:** the courier checks each bot on the hosts it already reaches (Telegram `getMe` and
    `getWebhookInfo`, Discord `GET /users/@me` and `GET /users/@me/guilds`, Slack's `auth.test` as before), every 10
    minutes, and pages once for a refused token, a second reader, a webhook, or a server none of the configured
    channels belongs to. Telegram pairing is a 10-minute window (`pair_until` beside `pair_code` in
    `connectors.json`; `open_pairing` and `close_pairing` on `POST /api/deploy/telegram`); outside it an unlisted
    account is ignored and not listed.
  - **The courier's folder on Windows:** **set up** and **update code** (the one at start-up included) set its
    permissions to SYSTEM, Administrators and the account PROMPIT runs as (`icacls /inheritance:r /grant:r`), as
    `deploy/setup-butler-user.ps1` does. Skipped for a drive, a system folder, a profile or one of its standard
    folders; the audit line `courier-acl` says which happened.
  - **Pro-Strata tool calls, streaming heartbeats & loop/patch reliability:** native tool schemas are offered to Pro-Strata
    (`engineHoldsToolCalls`) with short tool aliases (`read`, `write`, `patch`); timings-only SSE chunks (`timings_per_token`)
    advance step-clock liveness and drive `SPEED_LIVE` without inflating `streamedChars`; cleanly-closed raw `<tool_call>`
    payloads outside fences recover onto fenced blocks through the same guards and deduplicate against fences already in the
    reply while malformed/unknown calls stay refused; bare ```` ```patch ```` / ```` ```patch: ```` with plain path or
    `path:from-to` on the next line runs and renders in lockstep with `scanFences`; short hunk markers (`<<<`/`===`/`>>>`,
    bare `<<`/`>>`) and file-aware divider-only `====` recovery on code files prevent literal `====` corruption while leaving
    Markdown Setext headings untouched; unique trimmed-line indentation recovery is enabled for non-indent-sensitive files while
    Python/YAML/Makefiles stay strictly uniform-indent; `copy`/`move` carries ledger state only for already-known sources; and
    timed-out or killed sandbox tests are never adopted or declared passing.
  - **For the shell:** this is the first desktop build that passes `--shell-update` and carries the shell's half of
    "Self-install" (§5). Nothing else to change.
- **v0.2.1 (15–20 December 2026): Deno 2.9.9 (V8 15.8.62.23-rusty), Pro-Strata concurrent batching (`--batch` / `--batch-mtp`), stream-privacy panel blur, raw `<tool_call>` recovery & UI collapse, PDF render cap 12 → 48, per-folder engine log routing, and outbox multi-attachment / XML-namespace fixes. No new route, port, shipped file or network destination; new optional state fields (`strata_batch`, `strata_batch_mtp`, `ui.blur_left`, `ui.blur_mid`, `ui.blur_right`); `DISCORD_USER_AGENT` bumped to `0.2.1` (`courier/discord.ts`), so couriers pick up the update code on next restart.**
  - Local `deno.exe` replaced cleanly in place with verified 2.9.9 (`v8 15.8.62.23-rusty`, `typescript 6.0.3`, `rusty_v8` 158.0.0).
  - **Why 2.9.9:** first monthly maintenance release on the 2.9 LTS branch (7 December 2026): CLI source-map
    read-permission enforcement, `ext/node` FD path permission checks (`fstat`/`futimes`/`fchmod`/`fchown`),
    `napi_create_typedarray` and `brotliDecompressSync` safety fixes, `rustls`/`quinn-proto` TLS/QUIC dependency
    updates, and V8 15.8.62.23-rusty.
  - **The archives (verified against GitHub `.sha256sum` and release digest):**
    - Windows: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-x86_64-pc-windows-msvc.zip`,
      44,360,302 bytes, sha256 `efdeb5d780faba02b4af2dddaaae6b360c188f97f0e43774df56e0240b7aeade`.
      Extracted `deno.exe`: 101,419,296 bytes, sha256 `0c4af03c7512cd49fb3133539a75d4df13359ea4dc60fbf0029c8303ec061b88`,
      Authenticode-signed (`Valid`) by `Deno Land Inc.`, reports `deno 2.9.9 (stable, release, x86_64-pc-windows-msvc)`,
      `v8 15.8.62.23-rusty`, `typescript 6.0.3`.
    - Linux: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-x86_64-unknown-linux-gnu.zip`,
      43,134,427 bytes, sha256 `96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909`
      (release `.sha256sum` and GitHub digest agree).
  - **Pro-Strata concurrent batching, panel blur & outbox fixes:** ENGINE panel and Pro-Strata profiles gain `PARALLEL SLOTS` (`--batch N`, default Off/1, independent of SUBAGENTS) and strata-only `BATCH MTP` (`--batch-mtp`), enabling parallel folder tabs, parallel attachment digests, and parallel matching Pro-Strata Prop tasks (with `LLAMA_LOG` isolated per folder). Stream-privacy panel blur persists `ui.blur_{left,mid,right}` and injects `data-blur-{l,m,r}` in `serveIndex` for zero-flash reloads. Outbox release preserves distinct attachments replying to the same message and ignores fixed W3C XML namespace declarations (`xmlns="http://www.w3.org/2000/svg"`, etc.) in the outside-address hold.
  - **For the shell & courier:** ship `deno.exe` / `deno` 2.9.9 from this build. On Windows, pause and
    restart the courier scheduled task around replacing `%LOCALAPPDATA%\PROMPIT\deno.exe`. On Linux, replace
    `~/.local/share/PROMPIT/deno` by atomic rename (never overwrite in place while the courier runs), restart the
    courier, and **re-verify `deno bundle`** (experimental bundler ships inside the Deno binary).
  - **`MIN_DENO` is 2.9.9** (`prompit_doctor.ts`, held equal to `CLAUDE.md` §4 by test); `THIRD_PARTY_NOTICES.md`
    regenerated for `v2.9.9` (`2dd4b99c`) via `cargo-about` 0.9.3 (`rusty_v8 158.0.0`, ICU `LICENSE` updated verbatim at
    `2a51536d`, 870 Rust crates, under `CREDITS_DOC_MAX_BYTES`); `PROMPIT_MANUAL.md` example banner updated;
    `prompit_manifest.json` re-signed before packaging.
