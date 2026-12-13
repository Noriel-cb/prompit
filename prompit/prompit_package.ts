/**
 * Builds a distributable `dist/` from an explicit ALLOWLIST.
 *
 *   deno run --allow-read --allow-write --allow-run prompit_package.ts
 *
 * The Linux release (v12.14) is that same dist/, SIGNED, as a .tar.gz that keeps
 * the .sh launchers executable. Build, sign, then archive:
 *
 *   deno run --allow-read --allow-write dist/prompit_sign.ts sign dist <key-path>
 *   deno run --allow-read --allow-write prompit_package.ts linux-archive [dist-dir] [out.tar.gz]
 *
 * With no out.tar.gz the archive is prompit-<N.N.N>-linux.tar.gz beside this file, from the release's own signed
 * prompit_version.txt: the one name UPDATES' Check for updates downloads from a release (linuxArchiveName).
 *
 * The release's sums (the desktop app's updates): once every file the release attaches is in one folder,
 *
 *   deno run --allow-read --allow-write prompit_package.ts sums <release-folder> [key-path]
 *
 * writes SHA256SUMS (sha256sum's format, so `sha256sum -c SHA256SUMS` checks it) and SHA256SUMS.sig, signed with the
 * release key (prompit_sign.ts's own seal). Attach both. The key defaults to prompit_signing.key beside this file.
 *
 * An allowlist, never a denylist. A denylist ships the next file you add, and
 * the files that must not ship are the operator's conversations, their project
 * paths, and CLAUDE.md — 6,900 lines describing every weakness ever found in
 * this app, including the ones still open. That is worth more to an attacker
 * than the source is to a competitor.
 *
 * What this does NOT do, deliberately:
 *   - minify prompit_xterm.css (see LEGAL_VERBATIM below)
 *   - copy or vendor a Deno binary; see THIRD_PARTY_NOTICES.md, whose Deno
 *     section is incomplete until someone assembles the upstream notices
 */

import { verify, MANIFEST_NAME, seal, sha256File, KEY_NAME, SEAL_SUFFIX } from "./prompit_sign.ts";

// v12.75 (review): decoded, so a folder whose path has a space (or a %) is the folder itself, not "John%20Smith".
const HERE = decodeURIComponent(new URL("./", import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");
const OUT = HERE + "dist/";

/** The PDF.js version PROMPIT vendors (THIRD_PARTY_NOTICES.md and PDFJS_LICENSE.txt name it; a test holds the files'
 *  SHA-256 to the ones checked against npm's published integrity). */
export const PDFJS_VERSION = "6.5.438";
/** Whether a vendored PDF.js file still opens with Mozilla's Apache-2.0 header and names PDFJS_VERSION. PURE. */
export function pdfjsHeaderKept(text: string): boolean {
  const head = text.slice(0, 1200);
  return head.startsWith("/**\n * @licstart") && head.includes("Copyright 2024 Mozilla Foundation") &&
    head.includes('Licensed under the Apache License, Version 2.0 (the "License");') && head.includes(`pdfjsVersion = ${PDFJS_VERSION}`);
}

/** Copied byte-for-byte. */
export const VERBATIM = [
  "index.html",
  // the page's own script files (v11.67), in load order
  "prompit_ui_core.js",
  "prompit_ui_chat.js",
  "prompit_ui_history.js",
  "prompit_ui_composer.js",
  "prompit_ui_projects.js",
  "prompit_ui_workspace.js",
  "prompit_ui_engine.js",
  "prompit_ui_wire.js",
  "prompit_ui_city.js",
  "prompit_ui_rail.js",
  "prompit_ui_docs.js",
  "prompit_ui_init.js",
  "prompit_ui_terminal.js",
  "prompit_ui_props.js",
  "prompit_ui_propdesk.js",
  "prompit_ui_profiles.js",
  "prompit_ui_tail.js",
  "prompit.css",
  "prompit_highlight.js",
  "prompit_promport.js",
  "prompit_writer.ts",
  // The read wall's reader (next version), REQUIRED by the signature like the write worker.
  "prompit_reader.ts",
  // The page checker's child script (v12.14). REQUIRED by the signature, and it was missing
  // here: a dist built without it could not even be signed ("readfile dist/prompit_pagecheck.js").
  "prompit_pagecheck.js",
  // LIBRARY's download child (v12.96), REQUIRED by the signature like the two above.
  "prompit_libfetch.ts",
  // UPDATES' unpacking child and the applier the launchers run at the next start (next version), REQUIRED likewise.
  "prompit_unpack.ts",
  "prompit_apply.ts",
  // The engine Download's two children (next version), REQUIRED likewise.
  "prompit_enginefetch.ts",
  "prompit_engineunpack.ts",
  // The GIF writer's child (next version), REQUIRED likewise.
  "prompit_gifwriter.ts",
  // The PDF text/metadata reader and editor children (Wave 2), REQUIRED likewise.
  "prompit_pdfread.ts",
  "prompit_pdfedit.ts",
  // The data query and archive children (the media plan's Wave 3, 3E), REQUIRED likewise.
  "prompit_dataquery.ts",
  "prompit_archive.ts",
  // The document reader's child (the media plan's Wave 3, 3A), REQUIRED likewise.
  "prompit_docread.ts",
  // The picture inspector's child (the media plan's Wave 3, 3B), REQUIRED likewise.
  "prompit_imageinfo.ts",
  // PDF.js (the media plan's Wave 2): the two files PROMPIT's PDF pages load, REQUIRED by the signature. Copied as
  // Mozilla built them (pdfjs-dist 6.5.438, build/pdf.min.mjs and build/pdf.worker.min.mjs): each keeps its own
  // Apache-2.0 header, and the ship check below refuses a build that lost it.
  "prompit_pdf.mjs",
  "prompit_pdf_worker.mjs",
  "ACKNOWLEDGEMENTS.md",
  "prompit_xterm.js",
  "prompit_xterm_fit.js",
  "prompit.bat",
  // The Linux/macOS launcher (v11.22). Unverified off Windows; ships so the
  // start line can say what it found there.
  "prompit.sh",
  "PROMPIT_MANUAL.md",
  // The signing tool ships so an operator can verify a release with nothing
  // but the manifest's own public key, and sign their own copies.
  "prompit_sign.ts",
];

/**
 * Copied byte-for-byte AND never minified, whatever a future build step does.
 *
 * prompit_xterm.css carries the only copy of Fabrice Bellard's copyright that
 * travels in the files themselves — it is NOT in XTERM_LICENSE.txt. A minifier
 * stripping comments here would ship xterm.js's ancestry without its notice.
 */
export const LEGAL_VERBATIM = [
  "prompit_xterm.css",
  "XTERM_LICENSE.txt",
  "PDFJS_LICENSE.txt",
  "THIRD_PARTY_NOTICES.md",
  "LICENSE.md",
  // The two service logos DEPLOY shows (v12.8): Discord's brand rules forbid altering its file,
  // and Gotify's is CC BY 4.0 with its credit in THIRD_PARTY_NOTICES.md. Both travel as shipped.
  "prompit_logo_discord.svg",
  "prompit_logo_gotify.svg",
];

/** Bundled and minified. The server is the bulk of the value. */
export const BUNDLED: { entry: string; out: string }[] = [
  { entry: "prompit_server.ts", out: "prompit_server.js" },
];

/** Written by the build itself (next version): the release's version, one line, from PROMPIT_VERSION in
 *  prompit_config.ts, so an update can read a version the signature covers (the bundle's own copy is minified). */
export const GENERATED = ["prompit_version.txt"];

/** Needed to BUILD the bundle, never shipped. */
export const BUILD_ONLY = ["prompit_pty.ts", "prompit_core.ts", "prompit_actions.ts", "prompit_paths.ts", "prompit_scriptreads.ts", "prompit_config.ts", "prompit_secrets.ts", "prompit_state.ts", "prompit_record.ts", "prompit_sandbox.ts", "prompit_snapshots.ts", "prompit_pages.ts", "prompit_rules.ts", "prompit_outbox.ts", "prompit_tools.ts", "prompit_gguf.ts", "prompit_wire.ts", "prompit_skills.ts", "prompit_engine.ts", "prompit_meter.ts", "prompit_auth.ts", "prompit_preview.ts", "prompit_propstate.ts", "prompit_runs.ts", "prompit_chats.ts", "prompit_request.ts", "prompit_outline.ts", "prompit_terminals.ts", "prompit_deploy.ts", "prompit_deploylinux.ts", "prompit_looptypes.ts", "prompit_looptools.ts", "prompit_handoff.ts", "prompit_loop.ts", "prompit_protocol.ts", "prompit_thinking.ts", "prompit_containment.ts", "prompit_profiles.ts", "prompit_propstore.ts", "prompit_reminders.ts", "prompit_partner.ts", "prompit_watchmatch.ts", "prompit_attachments.ts", "prompit_pep.ts", "prompit_stream.ts", "prompit_run.ts", "prompit_assets.ts", "prompit_propdesk.ts", "prompit_projects.ts", "prompit_api.ts", "prompit_http.ts", "prompit_doctor.ts", "prompit_shelf.ts", "prompit_support.ts", "prompit_issues.ts", "prompit_hall.ts", "prompit_telegram.ts", "prompit_email.ts", "prompit_images.ts", "prompit_gif.ts", "prompit_webm.ts", "prompit_pagevideo.ts", "prompit_videoedit.ts", "prompit_progress.ts", "prompit_imagegen.ts", "prompit_videogen.ts", "prompit_secondary.ts", "prompit_audio.ts", "prompit_decision.ts", "prompit_embed.ts", "prompit_libcatalog.ts", "prompit_update.ts", "prompit_enginecatalog.ts", "prompit_engines.ts", "prompit_updaterepo.ts", "prompit_outfiles.ts", "prompit_office.ts", "prompit_mp4.ts", "prompit_pdf.ts", "prompit_pdfwriter.ts", "prompit_inspect.ts", "prompit_svgrender.ts", "prompit_imageedit.ts", "prompit_audioedit.ts"];

export const DEPLOY = ["README.md", "setup-butler-user.ps1", "run-as-butler.bat", "watchdog.ps1", "register-watchdog.ps1", "watchdog.sh", "setup-butler-user.sh", "run-as-butler.sh"];
/** The courier's SOURCE ships inside the install; the DEPLOY panel copies it
 *  to a sibling folder where its config and token live. Never the config. */
export const COURIER = ["courier.ts", "outbox.ts", "discord.ts", "setup.ts", "telegram.ts", "email.ts", "images.ts", "slack.ts", "office.ts", "README.md", "courier.json.example", "courier.bat", "courier.sh"];

/**
 * Refused outright. Not the mechanism — the allowlist above is — but a second
 * gate that FAILS THE BUILD if one of these ever appears in dist/, so a future
 * edit to the lists cannot quietly ship the operator's data.
 */
export const MUST_NEVER_SHIP = [
  "CLAUDE.md",
  "prompit_state.json",
  "prompit_secrets.json",
  // The PRIVATE signing key. A release carries the manifest (public key
  // inside) and never the key that made it.
  "prompit_signing.key",
  // A courier CONFIG holds the Gotify token and a mailbox password; only the
  // example ships.
  "courier/courier.json",
  "courier/courier.state.json",
  "courier/connectors.json",
  "courier/courier.status.json",
  "llama-crashes.log",
  ".prompit_chats",
  ".prompit_loop",
  ".prompit_run",
  ".prompit_trash",
  ".prompit_secaudit",
  ".prompit_skills",
  // Rollback points hold copies of the OPERATOR's project files.
  ".prompit_snapshots",
  // v12.72: an image job's folder, beside the server: a prompt and the picture before it is written. Emptied as each job
  // ends; a crash can leave one.
  ".prompit_images",
  ".prompit_videos",
  // Next version: a speech job's folder, beside the server: the spoken text's audio before it is placed. Emptied as
  // each job ends; a crash can leave one.
  ".prompit_speech",
  // v12.89: each project's last sd-cli log, with its prompt and the paths of its files.
  ".prompit_videologs",
  // v12.91: the search indexes: passages of PROMPIT's memory of each project, and the vectors of the operator's files and extra folders.
  ".prompit_embed",
  // v12.94: the folder llama-server is pointed at instead of its own config.ini: empty by design, and nothing to ship.
  ".prompit_engine_config",
  // Operator-registered tools are the operator's own scripts and allowlists.
  ".prompit_tools",
  // UPDATES (next version): a release being staged, and the previous version kept for Go back.
  ".prompit_update",
  ".prompit_previous",
  // Internal roadmap, like CLAUDE.md: it describes what is not built yet.
  "BUTLER_SECURITY_PLAN.md",
  // The ledger, in either form: it lists every accepted gap.
  "SECURITY_LEDGER.md",
  "SECURITY_LEDGER.pdf",
  "prompit_test.ts",
  "prompit_sec_audit.ts",
  "prompit_ui_check.ts",
  "prompit_package.ts",
  "deno.json",
  "ui_drafts",
  "archive",
  "DEBLOAT_BUGSWEEP_PLAN.md",
];

const exists = async (p: string) => await Deno.stat(p).then(() => true).catch(() => false);

/** Every file and folder under `root` (which ends in "/"), as "/"-joined relative
 *  paths, sorted. A link, or anything that is not a file or a folder, is refused:
 *  a release is plain files. */
async function walkTree(root: string): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [], dirs: string[] = [];
  const visit = async (rel: string) => {
    for await (const e of Deno.readDir(root + rel)) {
      const r = rel + e.name;
      const st = await Deno.lstat(root + r);
      if (st.isSymlink) throw new Error(`${r} is a link; a release holds plain files only`);
      if (st.isDirectory) { dirs.push(r); await visit(r + "/"); }
      else if (st.isFile) files.push(r);
      else throw new Error(`${r} is neither a file nor a folder`);
    }
  };
  await visit("");
  return { files: files.sort(), dirs: dirs.sort() };
}

/** What in a built tree must never ship (v12.14): a never-ship name as the whole
 *  path or as any whole run of its parts, at any depth; and any private key. */
export function neverShipIn(files: string[], dirs: string[]): string[] {
  return [...files, ...dirs].filter((p) =>
    /\.key$/i.test(p) ||
    MUST_NEVER_SHIP.some((n) => p === n || p.startsWith(n + "/") || p.endsWith("/" + n) || p.includes("/" + n + "/"))
  );
}

/** Every path a built release may hold (v12.75, review V7): what main() copies and bundles, and the manifest the signer
 *  writes. The archive took whatever was in the folder it was given, so a file put into dist/ after the build (a note, a
 *  copy of something private under a name the never-ship list does not know) went out in the release, unsigned. */
export function releaseNames(): Set<string> {
  return new Set([...VERBATIM, ...LEGAL_VERBATIM, ...BUNDLED.map((b) => b.out), MANIFEST_NAME, ...GENERATED,
    ...DEPLOY.map((f) => "deploy/" + f), ...COURIER.map((f) => "courier/" + f)]);
}

/** One ustar header (POSIX.1-1988), with owner 0 so the files belong to whoever
 *  extracts them. Printable ASCII names of at most 99 bytes: every release name is. */
export function tarHeader(name: string, size: number, mode: number, mtime: number, dir: boolean): Uint8Array<ArrayBuffer> {
  if (!/^[\x21-\x7e]{1,99}$/.test(name)) throw new Error(`${JSON.stringify(name)} cannot be a tar name here`);
  const oct = (n: number, width: number) => {
    const s = n.toString(8);
    if (s.length > width) throw new Error(`${name}: ${n} does not fit a tar field`);
    return s.padStart(width, "0");
  };
  const h = new Uint8Array(512);
  const put = (off: number, s: string) => h.set(new TextEncoder().encode(s), off);
  put(0, name);
  put(100, oct(mode, 7) + "\0");
  put(108, oct(0, 7) + "\0");
  put(116, oct(0, 7) + "\0");
  put(124, oct(size, 11) + "\0");
  put(136, oct(mtime, 11) + "\0");
  put(148, "        ");
  put(156, dir ? "5" : "0");
  put(257, "ustar\0");
  put(263, "00");
  let sum = 0;
  for (const b of h) sum += b;
  put(148, oct(sum, 6) + "\0 ");
  return h;
}

/** The Linux release's file name for a version ("v0.2.0" -> "prompit-0.2.0-linux.tar.gz"): the update package Check for
 *  updates downloads (prompit_enginefetch.ts updateAssetName, not imported: the child is never loaded into another
 *  module; the suite holds the two equal). */
export function linuxArchiveName(version: string): string { return `prompit-${version.slice(1)}-linux.tar.gz`; }

/** The Linux release (v12.14): the SIGNED dist as `prompit/…` in a .tar.gz, the
 *  .sh launchers executable. A zip made on Windows carries no file mode, and a
 *  double-click needs one. Refuses a folder that does not verify, a source tree,
 *  anything that must never ship, anything a release does not hold, and an
 *  archive written inside the release. */
export async function linuxArchive(dist: string, outFile: string): Promise<{ files: number; bytes: number }> {
  const root = dist.replace(/[\\/]+$/, "") + "/";
  const v = await verify(root.slice(0, -1));
  if (v.status !== "ok") throw new Error(`${root} does not verify (${v.status}): ${v.problems.join("; ") || "there is no manifest; sign it first"}`);
  if (!await exists(root + "prompit_server.js") || await exists(root + "prompit_server.ts")) {
    throw new Error(`${root} is not a built release: it must hold the bundled prompit_server.js and no prompit_server.ts`);
  }
  // Next version: UPDATES reads a release's version from this signed file, and refuses a package without it.
  if (!await exists(root + GENERATED[0])) throw new Error(`${root} has no ${GENERATED[0]}: build it again with this prompit_package.ts, then sign it`);
  // The folder the archive lands in, a root kept whole ("/" and "C:\", never "" or "C:").
  const cut = Math.max(outFile.lastIndexOf("/"), outFile.lastIndexOf("\\"));
  const outDir = cut < 0 ? "." : (cut === 0 || /^[A-Za-z]:$/.test(outFile.slice(0, cut))) ? outFile.slice(0, cut + 1) : outFile.slice(0, cut);
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const [realRoot, realOut] = [norm(await Deno.realPath(root)), norm(await Deno.realPath(outDir))];
  if (realOut === realRoot || realOut.startsWith(realRoot + "/")) throw new Error("the archive may not be written inside the release it holds");
  const tree = await walkTree(root);
  const bad = neverShipIn(tree.files, tree.dirs);
  if (bad.length) throw new Error(`these must never ship: ${bad.join(", ")}`);
  const named = releaseNames();
  const extra = [...tree.dirs.filter((d) => d !== "deploy" && d !== "courier"), ...tree.files.filter((f) => !named.has(f))];
  if (extra.length) throw new Error(`these are not part of a release (take them out of ${root}): ${extra.join(", ")}`);
  // The manifest's own signing time, so one signed release always packs the same.
  const signed = Date.parse((JSON.parse(await Deno.readTextFile(root + MANIFEST_NAME)) as { signed_at?: string }).signed_at ?? "");
  const mtime = Number.isFinite(signed) ? Math.floor(signed / 1000) : 0;
  const parts: Uint8Array<ArrayBuffer>[] = [tarHeader("prompit/", 0, 0o755, mtime, true)];
  for (const d of tree.dirs) parts.push(tarHeader(`prompit/${d}/`, 0, 0o755, mtime, true));
  for (const f of tree.files) {
    const data = await Deno.readFile(root + f);
    parts.push(tarHeader(`prompit/${f}`, data.length, f.endsWith(".sh") ? 0o755 : 0o644, mtime, false), data);
    if (data.length % 512) parts.push(new Uint8Array(512 - data.length % 512));
  }
  parts.push(new Uint8Array(1024));
  const gz = new Uint8Array(await new Response(new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  const tmp = `${outFile}.tmp-${crypto.randomUUID()}`;
  await Deno.writeFile(tmp, gz);
  await Deno.rename(tmp, outFile);
  return { files: tree.files.length, bytes: gz.length };
}

async function main() {
  if (await exists(OUT)) await Deno.remove(OUT, { recursive: true });
  await Deno.mkdir(OUT, { recursive: true });

  const missing: string[] = [];
  for (const f of [...VERBATIM, ...LEGAL_VERBATIM]) {
    if (!await exists(HERE + f)) { missing.push(f); continue; }
    await Deno.copyFile(HERE + f, OUT + f);
  }
  // The deployment scripts (v11.14) ship as a folder: read-before-you-run
  // PowerShell for the dedicated user and the watchdog, and their README.
  await Deno.mkdir(OUT + "deploy", { recursive: true });
  for (const f of DEPLOY) {
    if (!await exists(HERE + "deploy/" + f)) { missing.push("deploy/" + f); continue; }
    await Deno.copyFile(HERE + "deploy/" + f, OUT + "deploy/" + f);
  }
  await Deno.mkdir(OUT + "courier", { recursive: true });
  for (const f of COURIER) {
    if (!await exists(HERE + "courier/" + f)) { missing.push("courier/" + f); continue; }
    await Deno.copyFile(HERE + "courier/" + f, OUT + "courier/" + f);
  }

  // The launcher names the entry point, and in a distribution that entry point
  // is the BUNDLE. Rewritten here rather than kept as a second copy of the
  // file: two launchers would drift, and the one nobody runs during
  // development is the one that would rot. BOTH launchers (v12.14): only the
  // .bat was rewritten, so a Linux release started a file it did not carry.
  for (const launcher of ["prompit.bat", "prompit.sh"]) {
    if (missing.includes(launcher)) continue;
    const text = await Deno.readTextFile(OUT + launcher);
    const fixed = text.replaceAll("prompit_server.ts", "prompit_server.js");
    if (fixed === text) {
      console.error(`REFUSING TO BUILD: ${launcher} no longer names prompit_server.ts, so the`);
      console.error("distribution's launcher would point at a file that is not in dist/.");
      Deno.exit(1);
    }
    await Deno.writeTextFile(OUT + launcher, fixed);
  }
  if (missing.length) {
    console.error("REFUSING TO BUILD: these are on the allowlist and not on disk:\n  " + missing.join("\n  "));
    Deno.exit(1);
  }

  // The release's version (next version), from the one place it is set. Read from the source text, never from the bundle.
  {
    const m = /^export const PROMPIT_VERSION = "(v\d+\.\d+(?:\.\d+)?)";$/m.exec(await Deno.readTextFile(HERE + "prompit_config.ts"));
    if (!m) {
      console.error("REFUSING TO BUILD: prompit_config.ts has no PROMPIT_VERSION line this build can read.");
      Deno.exit(1);
    }
    await Deno.writeTextFile(OUT + GENERATED[0], m[1] + "\n");
  }

  for (const b of BUNDLED) {
    const cmd = new Deno.Command(Deno.execPath(), {
      args: ["bundle", "--minify", "--output", OUT + b.out, HERE + b.entry],
      stdout: "piped", stderr: "piped",
    });
    const r = await cmd.output();
    if (r.code !== 0) {
      console.error("bundle failed for " + b.entry + ":\n" + new TextDecoder().decode(r.stderr));
      Deno.exit(1);
    }
  }

  // The second gate. An allowlist that grew a mistake is still a mistake. It reads
  // the WHOLE tree (v12.14): it read only the top level, where `courier/courier.json`
  // could never match.
  const shipped = new Set<string>();
  for await (const e of Deno.readDir(OUT)) shipped.add(e.name);
  const tree = await walkTree(OUT);
  const leaked = neverShipIn(tree.files, tree.dirs);
  if (leaked.length) {
    console.error("REFUSING TO SHIP: these must never be distributed:\n  " + leaked.join("\n  "));
    Deno.exit(1);
  }

  // Compliance check, not a nicety: prompit_xterm.js and prompit_xterm_fit.js
  // carry NO notice of their own. Without these beside them the distribution is
  // xterm.js without its licence.
  for (const need of ["XTERM_LICENSE.txt", "PDFJS_LICENSE.txt", "THIRD_PARTY_NOTICES.md", "LICENSE.md"]) {
    if (!shipped.has(need)) {
      console.error("REFUSING TO SHIP: " + need + " is required in every distribution.");
      Deno.exit(1);
    }
  }
  const css = await Deno.readTextFile(OUT + "prompit_xterm.css");
  if (!css.includes("Fabrice Bellard")) {
    console.error("REFUSING TO SHIP: prompit_xterm.css has lost the Bellard notice — it was minified or truncated.");
    Deno.exit(1);
  }
  // PDF.js (the media plan's Wave 2): each file keeps Mozilla's Apache-2.0 header and its version line.
  for (const f of ["prompit_pdf.mjs", "prompit_pdf_worker.mjs"]) {
    if (!pdfjsHeaderKept(await Deno.readTextFile(OUT + f))) {
      console.error("REFUSING TO SHIP: " + f + " has lost PDF.js's licence header or its version line.");
      Deno.exit(1);
    }
  }

  let bytes = 0;
  const rows: string[] = [];
  for (const name of [...shipped].sort()) {
    const st = await Deno.stat(OUT + name);
    bytes += st.size;
    rows.push("  " + name.padEnd(26) + (st.size / 1024).toFixed(0).padStart(6) + " KB");
  }
  console.log("dist/ built — " + shipped.size + " files, " + (bytes / 1024 / 1024).toFixed(1) + " MB");
  console.log(rows.join("\n"));
  console.log("\nBuild-only, deliberately absent: " + BUILD_ONLY.join(", "));
  console.log("Notices present, Bellard notice intact, nothing on the never-ship list.");
  console.log("\nSTILL REQUIRED BEFORE RELEASE:");
  console.log("  - Deno: either require the user to install it, or ship it AND complete");
  console.log("    the Deno section of THIRD_PARTY_NOTICES.md (V8 is BSD-3-Clause and");
  console.log("    requires its notice in binary redistributions).");
  console.log("  - LICENSE.md is AGPL-3.0-only. Whoever receives this build must be able");
  console.log("    to get its matching source (AGPL section 6): say where, beside it.");
  console.log("  - Confirm the two xterm version numbers against the npm packages: the");
  console.log("    licence you ship has to match the version you ship.");
  console.log("  - ACKNOWLEDGEMENTS.md: the names and spellings are provisional. Check");
  console.log("    each against its own project before release. (This lived as a note on");
  console.log("    the page itself, where it was furniture for every reader; it belongs");
  console.log("    here, where it is read once by the person who can act on it.)");
}

/** The sums file a release carries, and its signature beside it (prompit_sign.ts seal: `<file>.sig`). */
export const SUMS_NAME = "SHA256SUMS";
export const SUMS_SIG_NAME = SUMS_NAME + SEAL_SUFFIX;
/** A name SHA256SUMS may list: letters, digits, `.`, `_` and `-` only, so a line is never a path and never two lines. */
export const SUMS_FILE_RE = /^[A-Za-z0-9._-]{1,200}$/;

/** SHA256SUMS's text for `dir`, in sha256sum's format: `<64 lowercase hex>  <name>` per line, sorted by name, each line
 *  ending in a newline. Every entry of the folder must be a plain file (no folder, no link) with a plain name; the two
 *  sums files themselves are left out. A key file is refused: it must never be listed or attached. */
export async function sumsText(dir: string): Promise<string> {
  const root = dir.replace(/[\\/]+$/, "");
  const names: string[] = [];
  for (const e of Deno.readDirSync(root)) {
    if (e.name === SUMS_NAME || e.name === SUMS_SIG_NAME) continue;
    if (!SUMS_FILE_RE.test(e.name) || e.name === "." || e.name === "..") throw new Error(`${JSON.stringify(e.name)}: a release file's name may hold only letters, digits, ".", "_" and "-"`);
    if (/\.key$/i.test(e.name)) throw new Error(`${e.name} looks like a key, which is never listed or attached: move it out of the folder`);
    const st = Deno.lstatSync(root + "/" + e.name);
    if (st.isSymlink || !st.isFile) throw new Error(`${e.name} is not a plain file (a folder or a link is refused)`);
    names.push(e.name);
  }
  if (!names.length) throw new Error(`${root} holds no release files`);
  names.sort();
  let text = "";
  for (const n of names) text += `${await sha256File(root + "/" + n)}  ${n}\n`;
  return text;
}

/** Write `dir`/SHA256SUMS and seal it with `keyPath` (writes SHA256SUMS.sig). Returns the key's fingerprint. */
export async function writeSums(dir: string, keyPath: string): Promise<{ sumsPath: string; sigPath: string; files: number; fingerprint: string }> {
  const text = await sumsText(dir);
  const sumsPath = dir.replace(/[\\/]+$/, "") + "/" + SUMS_NAME;
  await Deno.writeTextFile(sumsPath, text);
  const r = await seal(sumsPath, keyPath);
  return { sumsPath, sigPath: r.sealPath, files: text.split("\n").length - 1, fingerprint: r.fingerprint };
}

if (import.meta.main) {
  if (Deno.args[0] === "sums") {
    const dir = Deno.args[1];
    if (!dir) { console.error("usage: prompit_package.ts sums <release-folder> [key-path]"); Deno.exit(2); }
    try {
      const r = await writeSums(dir, Deno.args[2] ?? HERE + KEY_NAME);
      console.log(`wrote ${r.sumsPath} (${r.files} files) and ${r.sigPath}, key ${r.fingerprint}. Attach both to the release.`);
    } catch (e) {
      console.error("REFUSING TO WRITE THE SUMS: " + (e instanceof Error ? e.message : String(e)));
      Deno.exit(1);
    }
  } else if (Deno.args[0] === "linux-archive") {
    const dist = Deno.args[1] ?? OUT;
    let outFile = Deno.args[2];
    if (!outFile) {
      // Named for the version the release carries, so the file built is the file Check for updates looks for.
      const v = (await Deno.readTextFile(dist.replace(/[\\/]+$/, "") + "/" + GENERATED[0]).catch(() => "")).trim();
      if (!/^v\d{1,6}\.\d{1,6}(?:\.\d{1,6})?$/.test(v)) {
        console.error(`REFUSING TO ARCHIVE: ${dist} has no ${GENERATED[0]} with one version line: build it again with this prompit_package.ts, then sign it`);
        Deno.exit(1);
      }
      outFile = HERE + linuxArchiveName(v);
    }
    try {
      const r = await linuxArchive(dist, outFile);
      console.log(`wrote ${outFile}: ${r.files} files, ${(r.bytes / 1024 / 1024).toFixed(1)} MB, the .sh launchers executable`);
    } catch (e) {
      console.error("REFUSING TO ARCHIVE: " + (e instanceof Error ? e.message : String(e)));
      Deno.exit(1);
    }
  } else await main();
}
