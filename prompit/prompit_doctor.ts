// prompit_doctor.ts
// --doctor (v11.66): what this install says about itself without starting. Deno's version and the tested floor, the files it needs, integrity and the pinned key, audit chains, rollback stores and the orphaned record stores.
//
// Moved out of prompit_server.ts byte-for-byte (v11.66). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { state, loopDirFor } from "./prompit_state.ts";
import { LOOP_DIR, SCRIPT_DIR, PORT, HOST, PAGE_SCRIPTS } from "./prompit_config.ts";
import { joinPath, isFile } from "./prompit_core.ts";
import { verifyAuditChain, verifyAlertChain } from "./prompit_record.ts";
import { orphanedSnapshotStores } from "./prompit_snapshots.ts";
import { llamaPort, llamaBinary, modelsDir, listModels, invalidateVramCache, queryFreeVramMib, vramKind, llamaSearchNote, modelsPlaces } from "./prompit_engine.ts";

/** Loop/audit directories beside the server that belong to no registered
 *  project (v11.50). DELIBERATELY NOT RETIRED, unlike the snapshot store next
 *  to it: forgetting a project keeps its audit log on purpose — it is the
 *  record of what an unattended model did to files that are still there — and
 *  renaming it aside would break the `audit_head` anchor every alert carries
 *  into it, which is monitoring lowered rather than a bug fixed. What was
 *  actually missing is that nothing could SEE them, so nothing does. */
/** The install's own record stores (audit wave B, M7.4): `_install` (DEPLOY, the halls, the connectors) and `_profiles`
 *  (the engine settings). They belong to no project, so --doctor listed them as orphaned and never verified them. A
 *  test holds this list to every `"_…"` name the code audits under. */
export const INSTALL_LOOP_STORES = ["_install", "_profiles"] as const;

export function orphanedLoopStores(): { dir: string; bytes: number }[] {
  const live = new Set<string>();
  for (const name of Object.keys(state().projects ?? {})) live.add(loopDirFor(name));
  for (const name of INSTALL_LOOP_STORES) live.add(loopDirFor(name));
  const out: { dir: string; bytes: number }[] = [];
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(LOOP_DIR)]; } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory) continue;
    const abs = joinPath(LOOP_DIR, e.name);
    if (live.has(abs)) continue;
    let bytes = 0;
    try {
      for (const x of Deno.readDirSync(abs)) {
        if (!x.isFile) continue;
        try { bytes += Deno.statSync(joinPath(abs, x.name)).size ?? 0; } catch { /* gone */ }
      }
    } catch { /* unreadable */ }
    out.push({ dir: abs, bytes });
  }
  return out;
}

/* --- prompit --doctor ---------------------------------------------------------
 *
 * Everything needed to answer "it does not work" without a screen-share, in one
 * paste-able block. It starts nothing, loads no model, binds no port it does
 * not immediately release, and prints no token, no file contents and no key.
 *
 * Every environment read goes through the same permission probe the rest of the
 * file uses: `Deno.env.get` on a not-yet-granted permission blocks on an
 * interactive prompt whenever stdin is a TTY, which is how the launcher failed
 * to come up at all in §4.1 B1. A diagnostic that hangs is worse than none.
 */
export async function runDoctor(): Promise<void> {
  const line = (k: string, v: string) => console.log(`  ${k.padEnd(22)} ${v}`);
  const yn = (b: boolean) => (b ? "yes" : "NO");
  console.log("PROMPIT doctor\n");

  console.log("Runtime");
  line("deno", Deno.version.deno + (denoTooOld() ? `  (OLDER than the tested ${MIN_DENO})` : `  (tested on ${MIN_DENO}+)`));
  line("v8", Deno.version.v8);
  line("os / arch", `${Deno.build.os} / ${Deno.build.arch}`);
  line("install folder", SCRIPT_DIR);

  console.log("\nIntegrity");
  try {
    const signer = await import("./prompit_sign.ts");
    const v = await signer.verify(SCRIPT_DIR);
    line("manifest", v.status === "unsigned" ? "none (unsigned copy)" : v.status === "ok" ? `OK, ${v.checked} file(s), key ${v.fingerprint}` : `BAD: ${v.problems.join("; ")}`);
    line("pinned key", state().signing_fingerprint ?? "(none yet)");
  } catch (e) { line("manifest", `could not check: ${e instanceof Error ? e.message : String(e)}`); }

  // #1 (v11.34): the audit chain had no caller anywhere outside the loop
  // itself and the manual API route — this is the human-asked answer.
  console.log("\nAudit chains");
  try {
    const names = Object.keys(state().projects ?? {});
    if (!names.length) line("projects", "none registered");
    for (const p of names) {
      const v = verifyAuditChain(p);
      line(p, v.ok ? `ok, ${v.chained} chained line(s)${v.note ? " (" + v.note + ")" : ""}` : `BROKEN${v.broken?.line ? ` at line ${v.broken.line}` : ""}: ${v.broken?.why}`);
    }
    // M7.4: the install's own stores, verified as a project's are.
    for (const p of INSTALL_LOOP_STORES) {
      const v = verifyAuditChain(p);
      line(p, v.ok ? `ok, ${v.chained} chained line(s)${v.note ? " (" + v.note + ")" : ""}` : `BROKEN${v.broken?.line ? ` at line ${v.broken.line}` : ""}: ${v.broken?.why}`);
    }
    const av = verifyAlertChain();
    line("alerts.jsonl", av.ok ? `ok, ${av.chained} chained line(s)` : `BROKEN${av.broken?.line ? ` at line ${av.broken.line}` : ""}: ${av.broken?.why}`);
    // The chains of projects nobody has registered any more. Kept on purpose
    // (see orphanedLoopStores); counted here because until now nothing could
    // tell the operator they were there at all.
    const orphans = orphanedLoopStores();
    line("orphaned chains", orphans.length
      ? `${orphans.length}, ${(orphans.reduce((a, o) => a + o.bytes, 0) / 1_000_000).toFixed(1)} MB (forgotten projects; kept as the record of what ran there)`
      : "none");
  } catch (e) { line("chains", `could not check: ${e instanceof Error ? e.message : String(e)}`); }

  // The rollback store is the only layer that can undo damage, and until
  // v11.33 nothing told the operator when copies of their files were sitting
  // beside the server belonging to no project. Reported here rather than
  // swept: a start-up scan that DELETES the operator's file copies is not a
  // decision this code gets to make.
  console.log("\nRollback stores");
  try {
    const live = Object.keys(state().projects ?? {});
    line("registered projects", String(live.length));
    const orphans = orphanedSnapshotStores();
    const retired = orphans.filter((o) => o.retired);
    const loose = orphans.filter((o) => !o.retired);
    const mb = (n: number) => (n / 1_000_000).toFixed(1) + " MB";
    line("retired (forgotten)", retired.length ? `${retired.length}, ${mb(retired.reduce((a, o) => a + o.bytes, 0))}` : "none");
    line("orphaned (no project)", loose.length ? `${loose.length}, ${mb(loose.reduce((a, o) => a + o.bytes, 0))}` : "none");
    if (orphans.length) console.log(`  ${"".padEnd(22)} these belong to no open project. Nothing reads them; delete them by hand when you are sure.`);
  } catch (e) { line("stores", `could not read: ${e instanceof Error ? e.message : String(e)}`); }

  console.log("\nFiles it needs beside it");
  for (const f of ["index.html", ...PAGE_SCRIPTS, "prompit.css", "prompit_highlight.js", "prompit_promport.js"]) {
    line(f, yn(isFile(joinPath(SCRIPT_DIR, f))));
  }

  console.log("\nPermissions (as launched)");
  for (const [name, desc] of [["read", "read"], ["write", "write"], ["run", "run"], ["ffi", "ffi"]] as const) {
    let st = "unknown";
    try { st = Deno.permissions.querySync({ name: desc as "read" }).state; } catch { st = "unknown"; }
    line(name, st);
  }
  for (const port of [PORT, llamaPort()]) {
    let st = "unknown";
    try { st = Deno.permissions.querySync({ name: "net", host: `${HOST}:${port}` }).state; } catch { /* older runtime */ }
    line(`net ${HOST}:${port}`, st);
  }

  console.log("\nPorts");
  for (const [label, port] of [["app", PORT], ["engine", llamaPort()]] as const) {
    let free = false;
    try { const l = Deno.listen({ hostname: HOST, port }); l.close(); free = true; } catch { /* in use */ }
    line(`${label} ${port}`, free ? "free" : "IN USE (another PROMPIT or engine?)");
  }

  console.log("\nEngine");
  const bin = llamaBinary();
  line("llama-server", bin ?? `NOT FOUND. ${llamaSearchNote()} Set it under Engine paths.`);
  const dir = modelsDir();
  line("models folder", dir);
  let models: string[] = [];
  try { models = listModels().map((m) => m.name); } catch { /* unreadable */ }
  line("models found", models.length ? `${models.length}` : state().models_dir ? "0 (no .gguf files there)" : `0 (no .gguf files in ${modelsPlaces().join(", ")})`);

  console.log("\nGPU");
  invalidateVramCache();
  const free = await queryFreeVramMib();
  // Steam Deck part 1: nvidia-smi first; on Linux an AMD card's own counters when it gives nothing.
  const from = vramKind === "nvidia" ? "nvidia-smi" : vramKind === "amd-shared" ? "AMD, shared memory (VRAM + GTT)" : "AMD";
  line("free memory", free === null ? "no answer from nvidia-smi or an AMD card (fit line will be unavailable)" : `${free} MiB free (${from})`);

  console.log("\nTerminal");
  let sysRoot: string | null = null;
  try {
    if (Deno.permissions.querySync({ name: "env", variable: "SystemRoot" }).state === "granted") {
      sysRoot = Deno.env.get("SystemRoot") ?? null;
    }
  } catch { /* not granted: leave null */ }
  const loaded = await import("./prompit_pty.ts").catch(() => null);
  const termWhy = !loaded ? "the terminal module could not be loaded"
    : Deno.build.os === "windows" ? loaded.win32Unavailable(sysRoot) : loaded.posixUnavailable();
  line("available", termWhy ?? "yes");

  console.log("\nState");
  const sf = joinPath(SCRIPT_DIR, "prompit_state.json");
  if (!isFile(sf)) line("prompit_state.json", "absent (a fresh install)");
  else {
    try { JSON.parse(Deno.readTextFileSync(sf)); line("prompit_state.json", "readable"); }
    catch (e) { line("prompit_state.json", `UNREADABLE: ${e instanceof Error ? e.message : String(e)}`); }
  }
  console.log("\nNothing above is sent anywhere. Paste it into a bug report as-is.");
}

/**
 * The oldest Deno this is known to work on.
 *
 * Not a guess and not a wish: it is the version the suite has actually been run
 * against. PROMPIT depends on runtime behaviour that has moved before — the
 * import permission that `--deny-net` does not cover (§4.1i), the FFI surface
 * the terminal is built on, and `Deno.permissions.querySync`. On a runtime
 * older than this, those either do not exist or behave differently, and the
 * failure would surface as something unrelated hours later.
 *
 * A warning, never a refusal. Someone on an older Deno with a working setup
 * should not be locked out by a version string; they should be told, once, what
 * they are running and what was tested.
 */
// 2.9.7 since v12.23 (the operator, 1 October 2026: "Move everything to 2.9.7"). 2.9.8 since v12.68
// (the operator, 22 October 2026, "Go with 1 and 2"): 2.9.7 still trusts emSign ECC Root CA - G3, the
// root behind the eight eMudhra keys found weak in October 2026, and 2.9.8 drops it. 2.9.9 since
// 15 December 2026: V8 15.8.62.23-rusty (rusty_v8 158.0.0), CLI source-map read-permission enforcement,
// ext/node FD permission checks, napi/brotli safety fixes, and rustls/quinn-proto TLS/QUIC updates on
// the 2.9 LTS branch. A test holds it equal to CLAUDE.md's runtime line, so the two move together.
export const MIN_DENO = "2.9.9";

export function denoTooOld(): string | null {
  const parse = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
  const [a, b, c] = parse(Deno.version.deno);
  const [x, y, z] = parse(MIN_DENO);
  const older = a < x || (a === x && (b < y || (b === y && c < z)));
  if (!older) return null;
  return `This is Deno ${Deno.version.deno}. PROMPIT is tested on ${MIN_DENO} and newer; ` +
    `older runtimes differ in the permission and FFI behaviour it relies on. ` +
    `If something behaves strangely, update Deno before looking anywhere else.`;
}
