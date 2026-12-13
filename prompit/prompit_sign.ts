/* prompit_sign.ts — a release is a folder plus a signed manifest.
 *
 * WHAT THIS IS FOR. PROMPIT has no idea whether its own index.html or
 * prompit_server.ts is what shipped. A Prop-app installer, a stray script,
 * a "helpful" edit, or a process running under this account could change the
 * guard set and nothing would say so. A manifest — SHA-256 of every file that
 * executes, signed with a key the operator holds — lets the server refuse to
 * start when what is on disk is not what was signed.
 *
 * WHAT IT IS NOT. A server verifying itself is circular: a tamperer who also
 * edits the check wins. This is a GATE against everything that does not
 * target the check — which is most things — and the fingerprint printed at
 * every start is the piece that survives even that: the operator keeps it,
 * and a re-signed manifest under a different key has a different one. Say
 * that plainly rather than calling it a wall.
 *
 * Dependency-free: Ed25519 and SHA-256 come from WebCrypto inside Deno.
 *
 *   deno run --allow-read --allow-write prompit_sign.ts keygen             (once; writes prompit_signing.key — PRIVATE, gitignored)
 *   deno run --allow-read --allow-write prompit_sign.ts sign [dir] [key]   (writes <dir>/prompit_manifest.json; the key may live anywhere)
 *   deno run --allow-read              prompit_sign.ts verify [dir]        (what the server does at start)
 *   deno run --allow-read              prompit_sign.ts fingerprint [dir]   (of the manifest's key)
 */

export const MANIFEST_NAME = "prompit_manifest.json";
export const KEY_NAME = "prompit_signing.key";

/** Files a manifest MUST cover when they exist on disk: everything that runs
 *  or is served. `entry` is whichever server file the folder carries — the
 *  .ts source in an install, the bundled .js in a packaged release. */
/** The page's own script files (v11.67): index.html's inline script, cut into files. They run in
 *  the app origin with the page's full reach, so each one is REQUIRED, like index.html itself. */
export const INTEGRITY_PAGE_SCRIPTS = [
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
];
export const INTEGRITY_REQUIRED = ["index.html", ...INTEGRITY_PAGE_SCRIPTS, "prompit.css", "prompit_highlight.js", "prompit_promport.js", "prompit_writer.ts", "prompit_reader.ts", "prompit_pagecheck.js", "prompit_libfetch.ts", "prompit_unpack.ts", "prompit_apply.ts", "prompit_enginefetch.ts", "prompit_engineunpack.ts", "prompit_gifwriter.ts", "prompit_pdfread.ts", "prompit_pdfedit.ts", "prompit_dataquery.ts", "prompit_archive.ts", "prompit_docread.ts", "prompit_imageinfo.ts", "prompit_pdf.mjs", "prompit_pdf_worker.mjs"];
export const INTEGRITY_ENTRIES = ["prompit_server.ts", "prompit_server.js"];
/** The server's own modules (v11.51). `prompit_server.ts` was one file until
 *  the restructure; every file it imports RUNS with the server's full
 *  permissions, so each is covered exactly as the entry is. REQUIRED whenever
 *  the entry is the `.ts` source: a module missing from the manifest is a
 *  refusal, never a quiet gap. A packaged release carries the bundled `.js`,
 *  which has them inlined, so there they are covered only if present.
 *
 *  An explicit list, like everything else here — and a test walks the server's
 *  real import graph and fails if a module is imported and not listed, so the
 *  two cannot drift (a split that outran its signature would be a hole). */
export const INTEGRITY_SERVER_MODULES = ["prompit_core.ts", "prompit_actions.ts", "prompit_paths.ts", "prompit_scriptreads.ts", "prompit_config.ts", "prompit_secrets.ts", "prompit_state.ts", "prompit_record.ts", "prompit_sandbox.ts", "prompit_snapshots.ts", "prompit_pages.ts", "prompit_rules.ts", "prompit_outbox.ts", "prompit_tools.ts", "prompit_gguf.ts", "prompit_wire.ts", "prompit_skills.ts", "prompit_engine.ts", "prompit_meter.ts", "prompit_auth.ts", "prompit_preview.ts", "prompit_propstate.ts", "prompit_runs.ts", "prompit_chats.ts", "prompit_request.ts", "prompit_outline.ts", "prompit_terminals.ts", "prompit_deploy.ts", "prompit_deploylinux.ts", "prompit_looptypes.ts", "prompit_looptools.ts", "prompit_handoff.ts", "prompit_loop.ts", "prompit_protocol.ts", "prompit_thinking.ts", "prompit_containment.ts", "prompit_profiles.ts", "prompit_propstore.ts", "prompit_reminders.ts", "prompit_partner.ts", "prompit_watchmatch.ts", "prompit_attachments.ts", "prompit_pep.ts", "prompit_stream.ts", "prompit_run.ts", "prompit_assets.ts", "prompit_propdesk.ts", "prompit_projects.ts", "prompit_api.ts", "prompit_http.ts", "prompit_doctor.ts", "prompit_shelf.ts", "prompit_support.ts", "prompit_issues.ts", "prompit_hall.ts", "prompit_telegram.ts", "prompit_email.ts", "prompit_images.ts", "prompit_gif.ts", "prompit_webm.ts", "prompit_pagevideo.ts", "prompit_videoedit.ts", "prompit_progress.ts", "prompit_imagegen.ts", "prompit_videogen.ts", "prompit_secondary.ts", "prompit_audio.ts", "prompit_decision.ts", "prompit_embed.ts", "prompit_libcatalog.ts", "prompit_update.ts", "prompit_enginecatalog.ts", "prompit_engines.ts", "prompit_updaterepo.ts", "prompit_outfiles.ts", "prompit_office.ts", "prompit_mp4.ts", "prompit_pdf.ts", "prompit_pdfwriter.ts", "prompit_inspect.ts", "prompit_svgrender.ts", "prompit_imageedit.ts", "prompit_audioedit.ts"];
export const INTEGRITY_IF_PRESENT = [
  // Both launchers, not just the Windows one (v11.31). `prompit.bat` was covered
  // and `prompit.sh` was not, so the file that starts PROMPIT on Linux and macOS
  // — and carries its permission flags — was the one executable thing in the
  // folder nothing vouched for. IF_PRESENT, so a Windows-only copy is unaffected.
  "prompit_pty.ts", "prompit_xterm.js", "prompit_xterm_fit.js", "prompit_xterm.css",
  "prompit.bat", "prompit.sh", "deno.json",
  "prompit_sign.ts", "prompit_package.ts", "prompit_ui_check.ts",
  // The two service logos DEPLOY shows (v12.8): served, so covered. IF_PRESENT: without them the
  // rows simply show no logo.
  "prompit_logo_discord.svg", "prompit_logo_gotify.svg",
  // A release's version (next version), written by prompit_package.ts; UPDATES refuses a release without it signed.
  "prompit_version.txt",
];

export interface Manifest {
  version: number;
  signed_at: string;
  /** Ed25519 public key, raw 32 bytes, base64. */
  pubkey: string;
  files: Record<string, string>;
  /** Ed25519 over the canonical JSON of {version, signed_at, pubkey, files}. */
  signature: string;
}

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));
/** Decoded into a FRESH ArrayBuffer: WebCrypto's typings refuse a view that
 *  could sit on a SharedArrayBuffer, and this module never allocates one. */
const unb64 = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sha256File(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

/** The bytes that are signed: key order fixed, no whitespace. */
export function canonical(m: Omit<Manifest, "signature">): Uint8Array<ArrayBuffer> {
  const files: Record<string, string> = {};
  for (const k of Object.keys(m.files).sort()) files[k] = m.files[k];
  // Copied into a fresh buffer for the same reason as unb64.
  return new Uint8Array(new TextEncoder().encode(JSON.stringify({ version: m.version, signed_at: m.signed_at, pubkey: m.pubkey, files })));
}

/** Eight groups of four hex characters of SHA-256(pubkey): what the operator
 *  keeps and compares. */
export async function keyFingerprint(pubkeyB64: string): Promise<string> {
  const h = hex(await crypto.subtle.digest("SHA-256", unb64(pubkeyB64)));
  return h.slice(0, 32).match(/.{4}/g)!.join("-");
}

/** The operator's own SEALING key (v11.96): kept per user, outside every
 *  install and every project, and used only for seals (rules, tools, the
 *  shelf), never to sign an install. A `.key` name, so the model is refused it
 *  by name wherever it sits. */
export const SEAL_KEY_NAME = "prompit_seal.key";

export async function keygen(dir: string, name = KEY_NAME, kind = "prompit-signing-key"): Promise<{ keyPath: string; pubkey: string; fingerprint: string }> {
  const k = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const priv = b64(await crypto.subtle.exportKey("pkcs8", k.privateKey));
  const pub = b64(await crypto.subtle.exportKey("raw", k.publicKey));
  const keyPath = join(dir, name);
  // createNew: a key is never written over another one. v12.75 (review V4): readable by its owner only, from the moment
  // it exists (Linux and macOS; Windows has no mode bits, and the user's own folder is the boundary there).
  await Deno.writeTextFile(keyPath, JSON.stringify({ kind, private_pkcs8: priv, pubkey: pub }, null, 2) + "\n", { createNew: true, mode: 0o600 });
  return { keyPath, pubkey: pub, fingerprint: await keyFingerprint(pub) };
}

/** A key file's fingerprint, read from its public half. */
export async function keyFileFingerprint(keyPath: string): Promise<string> {
  const raw = JSON.parse(await Deno.readTextFile(keyPath)) as { pubkey?: unknown; private_pkcs8?: unknown };
  if (typeof raw.pubkey !== "string" || typeof raw.private_pkcs8 !== "string") throw new Error(`${keyPath} is not a PROMPIT key`);
  return keyFingerprint(raw.pubkey);
}

/** The name an old sealing key is moved aside to (next version): the time it was retired, and still a `.key` name, so
 *  the model is refused it by name like any other key. */
export function retiredSealKeyName(at: Date): string {
  return "prompit_seal." + at.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "") + ".retired.key";
}

/** Replace the operator's sealing key in `dir` (next version): the old file, when there is one, is MOVED aside under
 *  `retiredSealKeyName`, never deleted and never written over, and a new key is made in its place. A failed keygen
 *  puts the old file back, so a failed replace changes nothing. Anything at the key's name that is not a plain file
 *  (a folder, a link) is refused rather than moved. `makeKey` is the suite's door to a keygen that fails. */
export async function replaceSealKey(dir: string, now = new Date(), makeKey: typeof keygen = keygen): Promise<{ keyPath: string; fingerprint: string; retired: string | null; old_fingerprint: string | null }> {
  const keyPath = join(dir, SEAL_KEY_NAME);
  let present = false;
  try {
    const st = Deno.lstatSync(keyPath);
    if (!st.isFile) throw new Error(`${keyPath} is not a plain file; move it away yourself first`);
    present = true;
  } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; }
  let retired: string | null = null;
  let oldFp: string | null = null;
  if (present) {
    try { oldFp = await keyFileFingerprint(keyPath); } catch { /* not a key PROMPIT can read: moved aside all the same */ }
    const name = retiredSealKeyName(now);
    const to = join(dir, name);
    let taken = true;
    try { Deno.lstatSync(to); } catch (e) { if (e instanceof Deno.errors.NotFound) taken = false; else throw e; }
    if (taken) throw new Error(`${to} already exists; nothing was changed. Try again in a moment`);
    Deno.renameSync(keyPath, to);
    retired = name;
  }
  try {
    const k = await makeKey(dir, SEAL_KEY_NAME, "prompit-seal-key");
    return { keyPath: k.keyPath, fingerprint: k.fingerprint, retired, old_fingerprint: oldFp };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (!retired) throw new Error(`no new sealing key was made: ${why}`);
    let back = false;
    try { Deno.renameSync(join(dir, retired), keyPath); back = true; } catch { /* said below */ }
    throw new Error(`no new sealing key was made: ${why}; ${back ? "the old key is back in place" : `the old key is still in ${retired}`}`);
  }
}

async function loadKey(keyPath: string): Promise<{ priv: CryptoKey; pubkey: string }> {
  const raw = JSON.parse(await Deno.readTextFile(keyPath)) as { private_pkcs8?: string; pubkey?: string };
  if (!raw.private_pkcs8 || !raw.pubkey) throw new Error(`${keyPath} is not a PROMPIT signing key`);
  const priv = await crypto.subtle.importKey("pkcs8", unb64(raw.private_pkcs8), { name: "Ed25519" }, false, ["sign"]);
  return { priv, pubkey: raw.pubkey };
}

/** Which files a folder's manifest must cover. */
/**
 * Files in SUBDIRECTORIES that a manifest may cover (v11.32), named with
 * forward slashes.
 *
 * The manifest could not express a path at all: `verify` refused any key
 * containing a separator, and `integritySet` only ever listed bare filenames.
 * So `deploy/*.ps1` — which the DEPLOY panel launches ELEVATED through UAC —
 * and `courier/*.ts` — which becomes the live alert forwarder, the only
 * process that leaves this machine — were unsignable BY CONSTRUCTION, while
 * the server printed "signed release: N file(s) verified".
 *
 * An explicit allowlist, not a walk: a manifest whose contents depend on what
 * happens to be in a folder is a manifest an attacker can pad. Data and
 * documentation are deliberately absent — `courier.json.example` is a template
 * the operator edits, and the two `*_test.ts` never run in a deployment.
 */
export const INTEGRITY_SUBDIRS: Record<string, string[]> = {
  // The .sh files are the Linux counterparts (v12.12); each is signed where it is present.
  deploy: ["watchdog.ps1", "register-watchdog.ps1", "setup-butler-user.ps1", "run-as-butler.bat", "watchdog.sh", "setup-butler-user.sh", "run-as-butler.sh"],
  courier: ["courier.ts", "outbox.ts", "discord.ts", "setup.ts", "telegram.ts", "email.ts", "images.ts", "slack.ts", "office.ts", "courier.bat", "courier.sh"],
};

/** Is this manifest key a shape a manifest may name? Bare filename, or one of
 *  the allowlisted `<subdir>/<file>` pairs. Backslashes, `..`, drive letters
 *  and anything deeper stay refused. */
export function integrityKeyOk(f: string): boolean {
  if (f.includes("\\") || /^[A-Za-z]:/.test(f) || f.startsWith("/")) return false;
  const parts = f.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return false;
  if (parts.length === 1) return true;
  if (parts.length !== 2) return false;
  return (INTEGRITY_SUBDIRS[parts[0]] ?? []).includes(parts[1]);
}

export function integritySet(dir: string): { files: string[]; entry: string | null } {
  const has = (n: string) => { try { return Deno.statSync(join(dir, n)).isFile; } catch { return false; } };
  const entry = INTEGRITY_ENTRIES.find(has) ?? null;
  const sub: string[] = [];
  for (const [d, names] of Object.entries(INTEGRITY_SUBDIRS)) {
    for (const n of names) if (has(`${d}/${n}`)) sub.push(`${d}/${n}`);
  }
  const modules = entry === "prompit_server.ts" ? INTEGRITY_SERVER_MODULES : INTEGRITY_SERVER_MODULES.filter(has);
  const files = [...(entry ? [entry] : []), ...modules, ...INTEGRITY_REQUIRED, ...INTEGRITY_IF_PRESENT.filter(has), ...sub];
  return { files, entry };
}

export async function sign(dir: string, keyPath = join(dir, KEY_NAME)): Promise<{ manifestPath: string; files: number; fingerprint: string }> {
  const { priv, pubkey } = await loadKey(keyPath);
  const set = integritySet(dir);
  if (!set.entry) throw new Error(`no server entry (${INTEGRITY_ENTRIES.join(" or ")}) in ${dir}`);
  const files: Record<string, string> = {};
  for (const f of set.files) files[f] = await sha256File(join(dir, f));
  const body = { version: 1, signed_at: new Date().toISOString(), pubkey, files };
  const signature = b64(await crypto.subtle.sign({ name: "Ed25519" }, priv, canonical(body)));
  const manifestPath = join(dir, MANIFEST_NAME);
  await Deno.writeTextFile(manifestPath, JSON.stringify({ ...body, signature }, null, 2) + "\n");
  return { manifestPath, files: set.files.length, fingerprint: await keyFingerprint(pubkey) };
}

export interface Verdict {
  /** "unsigned" = no manifest; "ok"; "bad" = something is wrong, see problems. */
  status: "unsigned" | "ok" | "bad";
  fingerprint: string | null;
  checked: number;
  problems: string[];
  /** v12.69 (S12): when "ok", what each file hashed to as signed, for a check made later than the start
   *  (prompit_deploy.ts, rememberSignedFiles). Absent otherwise. */
  files?: Record<string, string>;
}

/** Optimization wave 1: how many files verify() hashes at once. Small enough for a slow hard disk or a network share as
 *  well as an SSD. */
export const VERIFY_HASH_AT_ONCE = 8;

/** What the server runs at start. Never throws. */
export async function verify(dir: string): Promise<Verdict> {
  let raw: string;
  try { raw = await Deno.readTextFile(join(dir, MANIFEST_NAME)); } catch { return { status: "unsigned", fingerprint: null, checked: 0, problems: [] }; }
  const problems: string[] = [];
  let m: Manifest;
  try { m = JSON.parse(raw) as Manifest; } catch { return { status: "bad", fingerprint: null, checked: 0, problems: [`${MANIFEST_NAME} is not JSON`] }; }
  if (!m || typeof m !== "object" || typeof m.pubkey !== "string" || typeof m.signature !== "string" || !m.files || typeof m.files !== "object") {
    return { status: "bad", fingerprint: null, checked: 0, problems: [`${MANIFEST_NAME} is missing pubkey, signature or files`] };
  }
  let fingerprint: string | null = null;
  try {
    fingerprint = await keyFingerprint(m.pubkey);
    const pub = await crypto.subtle.importKey("raw", unb64(m.pubkey), { name: "Ed25519" }, false, ["verify"]);
    const okSig = await crypto.subtle.verify({ name: "Ed25519" }, pub, unb64(m.signature), canonical(m));
    if (!okSig) problems.push("the signature does not match the manifest (edited after signing, or signed with another key)");
  } catch (e) {
    problems.push(`the manifest's key or signature is unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Coverage: every file that runs here must be in the manifest. A manifest
  // that quietly omits index.html is the obvious way around a hash list.
  const set = integritySet(dir);
  if (!set.entry) problems.push(`no server entry file in ${dir}`);
  for (const f of set.files) if (!(f in m.files)) problems.push(`${f} is on disk but not in the manifest`);
  // Optimization wave 1: the files are hashed VERIFY_HASH_AT_ONCE at a time, and the problems are then said in the
  // manifest's own order, each with the same words as when they were hashed one after another.
  const entries = Object.entries(m.files);
  const hashed: (string | null | undefined)[] = new Array(entries.length);   // undefined: not hashed; null: missing
  const toHash: number[] = [];
  entries.forEach(([f, want], i) => {
    if (typeof want === "string" && /^[0-9a-f]{64}$/.test(want) && integrityKeyOk(f)) toHash.push(i);
  });
  let next = 0;
  const worker = async () => {
    while (next < toHash.length) {
      const i = toHash[next++];
      try { hashed[i] = await sha256File(join(dir, entries[i][0])); } catch { hashed[i] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(VERIFY_HASH_AT_ONCE, toHash.length) }, worker));
  let checked = 0;
  entries.forEach(([f, want], i) => {
    if (typeof want !== "string" || !/^[0-9a-f]{64}$/.test(want)) { problems.push(`${f}: manifest entry is not a SHA-256`); return; }
    if (!integrityKeyOk(f)) { problems.push(`${f}: manifest names a path this install may not cover`); return; }
    const got = hashed[i];
    if (typeof got !== "string") { problems.push(`${f}: listed in the manifest but missing from disk`); return; }
    checked++;
    if (got !== want) problems.push(`${f}: CHANGED since it was signed`);
  });
  if (problems.length) return { status: "bad", fingerprint, checked, problems };
  return { status: "ok", fingerprint, checked, problems, files: { ...m.files } as Record<string, string> };
}

/* ------------------------------ sealed rules ---------------------------------
 *
 * A Prop app ships PROMPIT.md; the operator INSTALLS it. `seal` is the act
 * of installing: the operator's own key signs the rules file, and a Prop
 * whose rules do not match the seal — edited by anyone, including the
 * operator forgetting to re-seal — does not run. The seal is a detached
 * file beside the rules: {pubkey, sha256, signature}. The server accepts it
 * only under the key this install PINNED (v11.14), so an app author's key
 * cannot seal its own rules. Editing PROMPIT.md breaks the seal on purpose.
 */
export const SEAL_SUFFIX = ".sig";
export interface Seal { version: number; sealed_at: string; pubkey: string; sha256: string; signature: string }

export function sealCanonical(s: Omit<Seal, "signature">): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(JSON.stringify({ version: s.version, sealed_at: s.sealed_at, pubkey: s.pubkey, sha256: s.sha256 })));
}

export async function seal(rulesPath: string, keyPath: string): Promise<{ sealPath: string; fingerprint: string }> {
  const { priv, pubkey } = await loadKey(keyPath);
  const body = { version: 1, sealed_at: new Date().toISOString(), pubkey, sha256: await sha256File(rulesPath) };
  const signature = b64(await crypto.subtle.sign({ name: "Ed25519" }, priv, sealCanonical(body)));
  const sealPath = rulesPath + SEAL_SUFFIX;
  await Deno.writeTextFile(sealPath, JSON.stringify({ ...body, signature }, null, 2) + "\n");
  return { sealPath, fingerprint: await keyFingerprint(pubkey) };
}

export interface SealVerdict {
  /** "unsealed" = no .sig; "ok"; "broken" = the rules changed or the seal is not the key's. */
  status: "unsealed" | "ok" | "broken";
  fingerprint: string | null;
  why?: string;
}

/** Whether the seal beside `rulesPath` is intact. `expectFingerprint` is the
 *  install's pinned key: a valid seal under any OTHER key is "broken" here,
 *  which is what makes the seal the operator's and not the author's. */
export async function verifySeal(rulesPath: string, expectFingerprint: string | null): Promise<SealVerdict> {
  let raw: string;
  try { raw = await Deno.readTextFile(rulesPath + SEAL_SUFFIX); } catch { return { status: "unsealed", fingerprint: null }; }
  let s: Seal;
  try { s = JSON.parse(raw) as Seal; } catch { return { status: "broken", fingerprint: null, why: "the seal file is not JSON" }; }
  if (!s || typeof s.pubkey !== "string" || typeof s.signature !== "string" || typeof s.sha256 !== "string") {
    return { status: "broken", fingerprint: null, why: "the seal file is missing pubkey, sha256 or signature" };
  }
  let fingerprint: string | null = null;
  try {
    fingerprint = await keyFingerprint(s.pubkey);
    const pub = await crypto.subtle.importKey("raw", unb64(s.pubkey), { name: "Ed25519" }, false, ["verify"]);
    if (!await crypto.subtle.verify({ name: "Ed25519" }, pub, unb64(s.signature), sealCanonical(s))) {
      return { status: "broken", fingerprint, why: "the seal's signature does not match its contents" };
    }
  } catch (e) {
    return { status: "broken", fingerprint, why: `the seal's key or signature is unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!expectFingerprint) return { status: "broken", fingerprint, why: "this install trusts no key for seals yet, so no seal can be the operator's; sign the install first" };
  if (fingerprint !== expectFingerprint) return { status: "broken", fingerprint, why: `the seal was made by a different key (${fingerprint}) than this install trusts for seals (${expectFingerprint})` };
  let now: string;
  try { now = await sha256File(rulesPath); } catch { return { status: "broken", fingerprint, why: "the rules file is missing" }; }
  if (now !== s.sha256) return { status: "broken", fingerprint, why: `${rulesPath.split(/[\\/]/).pop()} has changed since it was sealed; re-seal it if the change is yours` };
  return { status: "ok", fingerprint };
}

function join(dir: string, name: string): string {
  return dir.replace(/[\\/]+$/, "") + (dir.includes("\\") && !dir.includes("/") ? "\\" : "/") + name;
}

/* ------------------------------ a tool's other files (audit S16.3) ----------
 * A tool's script may import helper modules from its own folder, and its folder is readable to it; until now only the
 * script was hashed, so a helper changed after sealing ran unchecked. `tool` lists every other file in the folder with
 * its SHA-256 into tool.json's `files`, and PROMPIT re-hashes them all when it loads the tool and again at every run.
 * Bounded, so the re-hash stays small: a folder past these is refused, never half sealed. A link is refused: a seal
 * vouches for bytes, and a link's bytes are somewhere else.
 */
export const TOOL_FOLDER_MAX_FILES = 256;
export const TOOL_FOLDER_MAX_DEPTH = 8;
export const TOOL_FOLDER_MAX_BYTES = 64 * 1024 * 1024;

/** Every file in a tool's folder but tool.json, its seal and the script, by its path under the folder ("/" between the
 *  parts), sorted; or why the folder cannot be sealed. Used by `tool` here and by PROMPIT's check (prompit_tools.ts). */
export function toolFolderFiles(toolDir: string, script: string): { files: string[] } | { error: string } {
  const files: string[] = [];
  let bytes = 0;
  const walk = (dir: string, rel: string, depth: number): string | null => {
    if (depth > TOOL_FOLDER_MAX_DEPTH) return `the tool's folder is more than ${TOOL_FOLDER_MAX_DEPTH} folders deep`;
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch (e) { return `the tool's folder could not be listed (${(e as Error).name})`; }
    for (const e of entries) {
      const sub = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && (e.name === "tool.json" || e.name === "tool.json" + SEAL_SUFFIX || e.name === script)) continue;
      const abs = join(dir, e.name);
      let st: Deno.FileInfo;
      try { st = Deno.lstatSync(abs); } catch (x) { return `${sub} in the tool's folder could not be read (${(x as Error).name})`; }
      if (st.isSymlink || e.isSymlink) return `${sub} in the tool's folder is a link, which a seal cannot vouch for`;
      if (st.isDirectory) { const why = walk(abs, sub, depth + 1); if (why) return why; continue; }
      if (!st.isFile) return `${sub} in the tool's folder is not a plain file`;
      if (files.length >= TOOL_FOLDER_MAX_FILES) return `the tool's folder holds more than ${TOOL_FOLDER_MAX_FILES} files`;
      bytes += st.size;
      if (bytes > TOOL_FOLDER_MAX_BYTES) return `the tool's folder holds more than ${TOOL_FOLDER_MAX_BYTES / 1048576} MB`;
      files.push(sub);
    }
    return null;
  };
  const why = walk(toolDir.replace(/[\\/]+$/, ""), "", 0);
  return why ? { error: why } : { files: files.sort() };
}

/* ------------------------------ the library shelf (v11.81) ------------------
 * Libraries the OPERATOR places beside the server (three.min.js and the
 * like), served to any project's Preview and render at /_shelf/<name>. The
 * rules for what may be shelved live here and only here; the server reads
 * them from this file. `sealShelf` lists what is in the folder with each
 * file's SHA-256 into shelf.json and seals it like a tool manifest, so a
 * file added, edited or sealed under another key is never served.
 */
export const SHELF_MANIFEST = "shelf.json";
/** Lowercase only, so a name has one spelling on Windows; no separators, so
 *  a name is never a path. */
export const SHELF_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.(?:js|mjs|css)$/;
export const SHELF_MAX_FILES = 32;
export const SHELF_MAX_BYTES = 8 * 1024 * 1024;

export async function sealShelf(shelfDir: string, keyPath: string): Promise<{ files: Record<string, string>; skipped: { name: string; why: string }[]; fingerprint: string }> {
  const files: Record<string, string> = {};
  const skipped: { name: string; why: string }[] = [];
  const names = [...Deno.readDirSync(shelfDir)].map((e) => e.name)
    .filter((n) => n !== SHELF_MANIFEST && n !== SHELF_MANIFEST + SEAL_SUFFIX).sort();
  for (const name of names) {
    if (!SHELF_NAME_RE.test(name)) { skipped.push({ name, why: "the name must be lowercase letters, digits, . _ or - and end in .js, .mjs or .css" }); continue; }
    const st = Deno.lstatSync(join(shelfDir, name));
    if (!st.isFile || st.isSymlink) { skipped.push({ name, why: "not a plain file" }); continue; }
    if (st.size > SHELF_MAX_BYTES) { skipped.push({ name, why: `larger than ${SHELF_MAX_BYTES / 1048576} MB` }); continue; }
    if (Object.keys(files).length >= SHELF_MAX_FILES) { skipped.push({ name, why: `the shelf holds at most ${SHELF_MAX_FILES} files` }); continue; }
    files[name] = await sha256File(join(shelfDir, name));
  }
  const manifestPath = join(shelfDir, SHELF_MANIFEST);
  await Deno.writeTextFile(manifestPath, JSON.stringify({ version: 1, files }, null, 2) + "\n");
  const r = await seal(manifestPath, keyPath);
  return { files, skipped, fingerprint: r.fingerprint };
}

// v12.75 (review): decoded, so a folder whose path has a space (or a %) is the folder itself, not "John%20Smith".
function here(): string {
  return decodeURIComponent(new URL("./", import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1").replace(/\/$/, "");
}

if (import.meta.main) {
  const [cmd, dirArg] = Deno.args;
  const dir = dirArg ? dirArg.replace(/[\\/]+$/, "") : here();
  try {
    if (cmd === "keygen") {
      const keyPath = join(dir, KEY_NAME);
      try { Deno.statSync(keyPath); console.error(`refusing: ${keyPath} already exists. Move it away first if you really want a new key.`); Deno.exit(2); } catch { /* good */ }
      const r = await keygen(dir);
      console.log(`wrote ${r.keyPath}  (PRIVATE. Never ship it, never commit it; .gitignore already excludes *.key)`);
      console.log(`key fingerprint: ${r.fingerprint}`);
      console.log(`Keep that fingerprint somewhere that is not this machine. PROMPIT prints it at every signed start; if it ever differs, the manifest was re-signed with a key that is not yours.`);
    } else if (cmd === "sign") {
      // sign [dir] [key-path]: the key may live anywhere (a USB stick, a
      // folder outside the install); naming it here means it never has to be
      // moved back beside the server to re-sign after a change.
      const r = await sign(dir, Deno.args[2] ?? join(dir, KEY_NAME));
      console.log(`wrote ${r.manifestPath}: ${r.files} file(s), key ${r.fingerprint}`);
    } else if (cmd === "verify") {
      const v = await verify(dir);
      console.log(`${v.status.toUpperCase()}: ${v.checked} file(s) checked${v.fingerprint ? `, key ${v.fingerprint}` : ""}`);
      for (const p of v.problems) console.log(`  - ${p}`);
      Deno.exit(v.status === "bad" ? 1 : 0);
    } else if (cmd === "fingerprint") {
      const m = JSON.parse(await Deno.readTextFile(join(dir, MANIFEST_NAME))) as Manifest;
      console.log(await keyFingerprint(m.pubkey));
    } else if (cmd === "seal") {
      // seal <project-dir> [key-path]: the key defaults to the one beside THIS tool.
      const project = dirArg;
      if (!project) { console.log("usage: prompit_sign.ts seal <project-dir> [key-path]"); Deno.exit(2); }
      const keyPath = Deno.args[2] ?? join(here(), KEY_NAME);
      // Whichever file actually holds the rules, in the server's own
      // precedence. Sealing PROMPIT.md unconditionally left a project carrying
      // the legacy CODIT.md unsealable: the signature landed on a file that
      // does not exist and the server, reading CODIT.md, saw no seal at all.
      const dir = project.replace(/[\\/]+$/, "");
      const legacy = join(dir, "CODIT.md");
      let rules = join(dir, "PROMPIT.md");
      try { Deno.statSync(rules); } catch { try { Deno.statSync(legacy); rules = legacy; } catch { /* neither: seal() reports it */ } }
      const r = await seal(rules, keyPath);
      const name = rules.slice(dir.length).replace(/^[\\/]/, "");
      console.log(`sealed ${rules} -> ${r.sealPath} under key ${r.fingerprint}. Editing ${name} breaks the seal; re-run this after every deliberate change.`);
    } else if (cmd === "tool") {
      // tool <tool-dir> [key-path] (v11.22): stamp the script's SHA-256 into
      // tool.json, then seal tool.json. The seal vouches for the manifest,
      // the manifest vouches for the script; PROMPIT refuses either changed.
      const toolDir = dirArg;
      if (!toolDir) { console.log("usage: prompit_sign.ts tool <tool-dir> [key-path]"); Deno.exit(2); }
      const keyPath = Deno.args[2] ?? join(here(), KEY_NAME);
      const manifestPath = join(toolDir.replace(/[\\/]+$/, ""), "tool.json");
      const m = JSON.parse(await Deno.readTextFile(manifestPath)) as Record<string, unknown>;
      const script = String(m.script ?? "");
      if (!script || /[\\/]/.test(script)) { console.error("tool.json must name a script file inside the tool's folder"); Deno.exit(2); }
      m.script_sha256 = await sha256File(join(toolDir.replace(/[\\/]+$/, ""), script));
      // Audit S16.3: and every other file in the folder, so a helper module is sealed as the script is.
      const others = toolFolderFiles(toolDir, script);
      if ("error" in others) { console.error(`not sealed: ${others.error}`); Deno.exit(2); }
      const files: Record<string, string> = Object.create(null);
      for (const f of others.files) files[f] = await sha256File(join(toolDir.replace(/[\\/]+$/, ""), f));
      m.files = files;
      await Deno.writeTextFile(manifestPath, JSON.stringify(m, null, 2) + "\n");
      const r = await seal(manifestPath, keyPath);
      console.log(`stamped ${script} (${String(m.script_sha256).slice(0, 12)}…)${others.files.length ? ` and ${others.files.length} other file(s)` : ""} into ${manifestPath} and sealed it -> ${r.sealPath} under key ${r.fingerprint}. Re-run after ANY edit to the tool's folder or the manifest.`);
    } else if (cmd === "sealkey") {
      // sealkey <dir> (v11.96): the operator's own sealing key, made in <dir>
      // if it is not there. One JSON line, read by the DEPLOY panel; the
      // server never reads the key itself.
      if (!dirArg) { console.log("usage: prompit_sign.ts sealkey <dir>"); Deno.exit(2); }
      const keyPath = join(dir, SEAL_KEY_NAME);
      let made = false;
      try { Deno.statSync(keyPath); } catch { await keygen(dir, SEAL_KEY_NAME, "prompit-seal-key"); made = true; }
      console.log(JSON.stringify({ keyPath, made, fingerprint: await keyFileFingerprint(keyPath) }));
    } else if (cmd === "sealkey-replace") {
      // sealkey-replace <dir> (next version): a NEW sealing key in <dir>, the old file moved aside, never deleted. One
      // JSON line, read by the DEPLOY panel; the server never reads either key.
      if (!dirArg) { console.log("usage: prompit_sign.ts sealkey-replace <dir>"); Deno.exit(2); }
      console.log(JSON.stringify(await replaceSealKey(dir)));
    } else if (cmd === "keyfp") {
      // keyfp <key-path> (v11.96): a key file's fingerprint, one JSON line.
      if (!dirArg) { console.log("usage: prompit_sign.ts keyfp <key-path>"); Deno.exit(2); }
      console.log(JSON.stringify({ fingerprint: await keyFileFingerprint(dirArg) }));
    } else if (cmd === "shelf") {
      // shelf <shelf-dir> <key-path> (v11.81): one JSON line, read by the DEPLOY panel's seal button.
      const keyPath = Deno.args[2];
      if (!dirArg || !keyPath) { console.log("usage: prompit_sign.ts shelf <shelf-dir> <key-path>"); Deno.exit(2); }
      console.log(JSON.stringify(await sealShelf(dir, keyPath)));
    } else {
      console.log("usage: prompit_sign.ts keygen [dir] | sign [dir] [key-path] | verify [dir] | fingerprint [dir] | seal <project-dir> [key-path] | tool <tool-dir> [key-path] | shelf <shelf-dir> <key-path> | sealkey <dir> | sealkey-replace <dir> | keyfp <key-path>");
      Deno.exit(2);
    }
  } catch (e) {
    console.error(`prompit_sign: ${e instanceof Error ? e.message : String(e)}`);
    Deno.exit(1);
  }
}
