// prompit_tools.ts
// Operator tools: the sealed manifest and what it may never grant, the protected project writes, the tamper latch, loading, and the scoped run.
//
// Moved out of prompit_server.ts byte-for-byte (v11.57). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, normAbs, isAbsolutePath, isFilesystemRoot, isDir, isFile, sha256HexBytes } from "./prompit_core.ts";
import { SCRIPT_DIR, SANDBOX_MEM_MB, SANDBOX_RUN_OUTPUT_CAP } from "./prompit_config.ts";
import { PROMPIT_FILE_NAME, LEGACY_RULES_FILE, PROJECT_SKILLS_DIR, OUTBOX_DECIDED, OUTBOX_DIR, NO_WRITE_DIRS, isInsideRoot, DISCORD_INBOX_NAME, TELEGRAM_INBOX_NAME, SLACK_INBOX_NAME, EMAIL_INBOX_NAME } from "./prompit_paths.ts";
import { loopDirFor, appendAlert, sealPin, state } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { type SandboxRunResult, spawnScoped } from "./prompit_sandbox.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { deployDirs } from "./prompit_deploy.ts";

/* ---- operator-registered tools (v11.22) ------------------------------------
 *
 * A tool is a script the OPERATOR registers by name, in
 * `.prompit_tools/<name>/tool.json` beside the server, with its own list of
 * what it may read and write. The manifest is SEALED under the install's
 * pinned signing key (`prompit_sign.ts seal <tool.json>`); an unsealed or
 * foreign-key manifest is refused, so nothing the model writes can register
 * a tool, and nothing a model writes can widen one. The model calls a tool
 * by name; PROMPIT runs the script as a scoped child with EXACTLY the
 * manifest's allowlist, every other permission denied, in the same Job
 * Object every scoped child gets. Two rules are walls, not settings:
 *
 *   - NO NETWORK. `allow_net` is not a field; a tool that must reach the
 *     world writes an outbox request and the courier carries it after a
 *     human tap (the airlock, v11.16). The machine boundary stays closed.
 *   - NO WRITE INTO THE INSTALL, and no read of its state or secrets, whatever
 *     the manifest says. The operator's key signs manifests; it does not get
 *     to sign PROMPIT's own state away.
 *
 * MCP servers are not called by the model. If they are ever adapted, they
 * are one kind of tool behind this same manifest, never a direct client.
 */
export const TOOLS_DIR = joinPath(SCRIPT_DIR, ".prompit_tools");

export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const TOOL_TIMEOUT_MAX_MS = 5 * 60_000;

export const TOOL_ARGS_MAX = 20_000;

export interface ToolManifest {
  name: string;
  description: string;
  /** Script file inside the tool's own folder. */
  script: string;
  /** Absolute paths, or `$PROJECT` / `$PROJECT/sub` for the running project. */
  allow_read: string[];
  allow_write: string[];
  timeout_ms: number;
  /** SHA-256 of the script file. The seal signs the manifest; this is how
   *  the manifest vouches for the script, so an edited script is refused
   *  the same as an edited manifest. `prompit_sign.ts tool <dir> <key>`
   *  fills it and seals in one step. */
  script_sha256: string;
  /** Audit S16.3: every other file in the tool's folder, by its path under the folder, with its SHA-256
   *  (`prompit_sign.ts tool` fills it). Absent in a manifest sealed before it: such a tool runs only while its folder
   *  holds nothing but tool.json, its seal and the script. */
  files?: Record<string, string>;
}

/**
 * The paths inside a project that PROMPIT's own guards keep the model out of,
 * as absolute paths under `root`.
 *
 * A write grant may neither BE one of these, sit inside one, nor CONTAIN one.
 * Deno's `--allow-write` hands the child a whole SUBTREE and has no exclusion
 * syntax, so a grant of the project root is a grant of `PROMPIT.md`, the kill
 * switch, the seal and `outbox/approved/` along with it — the model's own
 * arguments then reach them through a script the operator sealed for something
 * else entirely. The manifest is the only place this can be refused.
 *
 * The spellings are the guards' own; a test asserts that every entry here is
 * still refused by `writeRefusedReason` or `rulesFileRefusal`, so the two
 * cannot drift apart in silence (§4.2 #17).
 */
export function protectedProjectWrites(root: string): { abs: string; rel: string }[] {
  const rels = [
    PROMPIT_FILE_NAME, LEGACY_RULES_FILE, PROMPIT_FILE_NAME + ".sig", LEGACY_RULES_FILE + ".sig",
    ".prompit_halt", ".prompit_trash", PROJECT_SKILLS_DIR,
    ...[...OUTBOX_DECIDED].map((d) => `${OUTBOX_DIR}/${d}`),
    // Audit S16.2: the inboxes writeRefusedReason keeps the model out of. A tool granted one could be driven to forge a
    // message a person never wrote.
    ...[DISCORD_INBOX_NAME, TELEGRAM_INBOX_NAME, SLACK_INBOX_NAME, EMAIL_INBOX_NAME].map((n) => `inbox/${n}`),
    ...[...NO_WRITE_DIRS],
  ];
  return rels.map((rel) => ({ abs: normAbs(joinPath(root, rel)), rel }));
}

/** Expand `$PROJECT` and refuse anything a manifest may not grant. Returned
 *  paths are what the child's flags will carry, verbatim. */
export function toolManifestRefusal(m: ToolManifest, root: string): string | null {
  if (!TOOL_NAME_RE.test(m.name)) return "the tool name must be lowercase letters, digits, _ or - (32 at most)";
  if (!m.script || /[\\/]/.test(m.script) || m.script.startsWith(".")) return "script must be a plain filename inside the tool's folder";
  // v12.75 (review F10): the tool's own folder is in its read grant too, and it is the install's path, which nothing checked.
  if (joinPath(TOOLS_DIR, m.name).includes(",")) return `PROMPIT's folder (${SCRIPT_DIR}) has a comma in its path, which Deno reads as a list separator, so no tool can be given its own folder`;
  const install = normAbs(SCRIPT_DIR).toLowerCase();
  for (const [kind, list] of [["allow_read", m.allow_read], ["allow_write", m.allow_write]] as const) {
    for (const p of list) {
      if (p.includes(",")) return `${kind}: "${p}" contains a comma, which Deno reads as a list separator`;
      // A drive root is refused on the RAW string, before normalisation can
      // strip its slash and make it read as "not absolute" instead.
      if (/^[A-Za-z]:[\\/]?$/.test(p.trim()) || /^[\\/]+$/.test(p.trim())) return `${kind}: "${p}" is a whole drive`;
      const abs = normAbs(p);
      if (!isAbsolutePath(abs)) return `${kind}: "${p}" is not absolute (use $PROJECT for the project)`;
      const low = abs.toLowerCase();
      if (low === install || low.startsWith(install + "\\") || low.startsWith(install + "/")) {
        // The tool's own folder is the one part of the install it may READ.
        const own = normAbs(joinPath(TOOLS_DIR, m.name)).toLowerCase();
        if (kind === "allow_write" || !(low === own || low.startsWith(own + "\\") || low.startsWith(own + "/"))) {
          return `${kind}: "${p}" is inside PROMPIT's own folder; a tool may not touch the install (its own folder is readable without asking)`;
        }
      }
      if (isFilesystemRoot(abs)) return `${kind}: "${p}" is a whole drive`;
      // v12.69 (S27): nor a folder that HOLDS the install, nor one that overlaps a folder DEPLOY uses. A grant is the
      // whole folder, so a parent of the install granted the install too, and a tool's output reaches the model: the
      // courier's secrets file and the signing key are never PROMPIT's to read, through a tool or any other way.
      if (isInsideRoot(abs, SCRIPT_DIR)) {
        return `${kind}: "${p}" holds PROMPIT's own folder, and a grant is the whole folder; name the folders the tool needs instead`;
      }
      const dd = deployDirs();
      for (const [what, dir] of [["courier", dd.courier], ["Gotify", dd.gotify], ["signing key", state().deploy?.key_dir ?? ""]] as const) {
        if (dir && (isInsideRoot(abs, dir) || isInsideRoot(dir, abs))) {
          return `${kind}: "${p}" overlaps the ${what} folder (${dir}), which no tool may ${kind === "allow_write" ? "write" : "read"}`;
        }
      }
      // The model-facing write guards, subtracted from the grant (v11.30).
      // Reads are not treated this way: `sensitiveReadReason` matches a
      // PATTERN against files that may not exist yet, so there is nothing
      // finite to subtract. What a tool may read is the operator's decision
      // and the manual says plainly that its output reaches the model.
      if (kind === "allow_write") {
        for (const prot of protectedProjectWrites(root)) {
          const covers = isInsideRoot(abs, prot.abs);   // the grant contains it
          const inside = isInsideRoot(prot.abs, abs);   // the grant sits inside it
          if (!covers && !inside) continue;
          return `allow_write: "${p}" ${covers ? "covers" : "is inside"} ${prot.rel}, which PROMPIT keeps the ` +
            `model out of (the rules, the kill switch, the seal, the outbox's decided folders, and the ` +
            `directories other tools run from). A tool's grant is a whole subtree and Deno has no way to ` +
            `carve one path out of it, so name the subdirectories the tool actually writes instead.`;
        }
      }
    }
  }
  if (!Number.isFinite(m.timeout_ms) || m.timeout_ms <= 0 || m.timeout_ms > TOOL_TIMEOUT_MAX_MS) return `timeout_ms must be 1..${TOOL_TIMEOUT_MAX_MS}`;
  return null;
}

export function expandToolPath(p: string, root: string): string {
  return p === "$PROJECT" ? root : p.startsWith("$PROJECT/") || p.startsWith("$PROJECT\\") ? joinPath(root, p.slice("$PROJECT/".length)) : p;
}

/** Parse a manifest file's JSON into the closed shape. Unknown fields are
 *  dropped; `allow_net` in particular is not a thing and its presence is a
 *  refusal, so an author cannot believe it worked. */
export function parseToolManifest(raw: unknown, folderName: string, root: string): { manifest: ToolManifest } | { error: string } {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : null;
  if (!o) return { error: "tool.json is not an object" };
  if ("allow_net" in o || "allow_run" in o || "allow_env" in o || "allow_ffi" in o) {
    return { error: "allow_net / allow_run / allow_env / allow_ffi are not permitted in a tool manifest: a tool never reaches the network or another process; use the outbox" };
  }
  const list = (k: string) => Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is string => typeof x === "string").map((s) => expandToolPath(s.trim(), root)) : [];
  const m: ToolManifest = {
    name: String(o.name ?? folderName).trim(),
    description: String(o.description ?? "").trim().slice(0, 300),
    script: String(o.script ?? "").trim(),
    allow_read: list("allow_read"),
    allow_write: list("allow_write"),
    timeout_ms: Number(o.timeout_ms ?? 60_000),
    script_sha256: String(o.script_sha256 ?? "").trim().toLowerCase(),
  };
  if ("files" in o) {
    // Audit S16.3: a closed shape. Each key a plain path under the tool's folder, each value a SHA-256.
    const f = o.files;
    if (!f || typeof f !== "object" || Array.isArray(f)) return { error: "files must be an object of path -> SHA-256 (prompit_sign.ts tool <dir> <key> fills it)" };
    // A prototype-free object, so a file named `__proto__` or `constructor` is a key like any other.
    const files: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      const segs = k.split("/");
      if (!k || k.includes("\\") || segs.some((x) => !x || x === "." || x === "..") || /^[A-Za-z]:/.test(k)) return { error: `files: "${k}" is not a path inside the tool's folder` };
      if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v.trim().toLowerCase())) return { error: `files: "${k}" has no SHA-256 hex digest (prompit_sign.ts tool <dir> <key> fills it)` };
      files[k] = v.trim().toLowerCase();
    }
    m.files = files;
  }
  if (m.name !== folderName) return { error: `the manifest's name "${m.name}" must equal its folder name "${folderName}"` };
  if (!/^[0-9a-f]{64}$/.test(m.script_sha256)) return { error: "script_sha256 is missing or not a SHA-256 hex digest (prompit_sign.ts tool <dir> <key> fills it)" };
  const why = toolManifestRefusal(m, root);
  return why ? { error: why } : { manifest: m };
}

/** Which tool-manifest refusals are tamper-shaped and worth a page: a
 *  script edited after sealing, or a manifest signed by a different key -
 *  never an unsealed or malformed manifest, which is the ordinary state
 *  of a tool nobody has finished setting up, and which every run reports
 *  again, so paging on it would train the operator to ignore a warn
 *  (v11.34, finding #7). Matched against the exact wording loadTools
 *  produces below - one owner for the reason, one owner for the words. */
export function toolRefusalIsTamper(why: string): boolean {
  return /has CHANGED since the manifest was sealed|signed by a DIFFERENT key/.test(why);
}

/** The refusal each tool was last paged for, per project directory, so a
 *  persistent tamper-shaped refusal pages ONCE and repeats only in the
 *  audit log - the chainBreakReported pattern (v11.35 review, low). A
 *  different refusal, or the tool healing and breaking again, pages again.
 *  Returns whether a page went out. */
export const toolRefusalReported = new Map<string, string>();

export function alertToolRefusal(project: string, name: string, why: string): boolean {
  if (!toolRefusalIsTamper(why)) return false;
  const key = `${loopDirFor(project)}|${name}`;
  if (toolRefusalReported.get(key) === why) {
    loopAudit(project, "tool-refused", `${name}: ${why} (already reported)`);
    return false;
  }
  toolRefusalReported.set(key, why);
  appendAlert("tool-refused", project, `${name}: ${why}`, "warn");
  return true;
}

/** A tool that loads clean again forgets its last report, so the next
 *  break is a new page. */
export function clearToolRefusal(project: string, name: string): void {
  toolRefusalReported.delete(`${loopDirFor(project)}|${name}`);
}

/** Every registered tool, with the reason any of them is unusable. Sealing
 *  is checked HERE, per manifest, against the install's pinned key. */
export async function loadTools(root: string): Promise<{ tools: ToolManifest[]; refused: { name: string; why: string }[] }> {
  const tools: ToolManifest[] = [];
  const refused: { name: string; why: string }[] = [];
  if (!isDir(TOOLS_DIR)) return { tools, refused };
  const pin = sealPin();
  let signer: typeof import("./prompit_sign.ts") | null = null;
  try { signer = await import("./prompit_sign.ts"); } catch { /* reported per tool below */ }
  for (const e of Deno.readDirSync(TOOLS_DIR)) {
    if (!e.isDirectory || !TOOL_NAME_RE.test(e.name)) continue;
    const file = joinPath(joinPath(TOOLS_DIR, e.name), "tool.json");
    if (!isFile(file)) continue;
    if (!signer) { refused.push({ name: e.name, why: "the signing tool is missing, so no manifest can be verified" }); continue; }
    const v = await signer.verifySeal(file, pin);
    if (v.status !== "ok") { refused.push({ name: e.name, why: v.status === "unsealed" ? "tool.json is not sealed (prompit_sign.ts seal <tool.json> <key>)" : (v.why ?? "the seal does not verify") }); continue; }
    let raw: unknown;
    try { raw = JSON.parse(Deno.readTextFileSync(file)); } catch { refused.push({ name: e.name, why: "tool.json is not valid JSON" }); continue; }
    const p = parseToolManifest(raw, e.name, root);
    if ("error" in p) { refused.push({ name: e.name, why: p.error }); continue; }
    const scriptPath = joinPath(joinPath(TOOLS_DIR, e.name), p.manifest.script);
    if (!isFile(scriptPath)) { refused.push({ name: e.name, why: `script ${p.manifest.script} is not in the tool's folder` }); continue; }
    let actual: string;
    try { actual = sha256HexBytes(Deno.readFileSync(scriptPath)); } catch { refused.push({ name: e.name, why: "the script could not be read" }); continue; }
    if (actual !== p.manifest.script_sha256) { refused.push({ name: e.name, why: `script ${p.manifest.script} has CHANGED since the manifest was sealed (re-run prompit_sign.ts tool)` }); continue; }
    const folder = await toolFolderRefusal(joinPath(TOOLS_DIR, e.name), p.manifest);
    if (folder) { refused.push({ name: e.name, why: folder }); continue; }
    tools.push(p.manifest);
  }
  return { tools, refused };
}

/**
 * Audit S16.3: every other file in the tool's folder, re-hashed against the manifest's `files`, or why the tool may not
 * run. A changed file is said in the words a changed script is (a page goes out: toolRefusalIsTamper); a file the seal
 * does not list, or one it lists that is gone, asks for a re-seal. A manifest sealed before `files` existed runs only
 * while the folder holds nothing but tool.json, its seal and the script. Asked when the tool is loaded and again at
 * every run, as the script's own hash is.
 */
export async function toolFolderRefusal(own: string, m: ToolManifest): Promise<string | null> {
  let signer: typeof import("./prompit_sign.ts");
  try { signer = await import("./prompit_sign.ts"); } catch { return "the signing tool is missing, so the tool's folder cannot be checked"; }
  const listed = signer.toolFolderFiles(own, m.script);
  if ("error" in listed) return listed.error;
  if (!m.files) {
    return listed.files.length
      ? `the tool's folder holds ${listed.files.length} file(s) its sealed manifest does not list (${listed.files.slice(0, 3).join(", ")}); re-seal this tool (prompit_sign.ts tool) so they are sealed too`
      : null;
  }
  for (const rel of listed.files) {
    const want = Object.hasOwn(m.files, rel) ? m.files[rel] : undefined;
    if (!want) return `${rel} in the tool's folder is not in its sealed manifest; re-seal this tool (prompit_sign.ts tool) if it is yours`;
    let got: string;
    try { got = sha256HexBytes(Deno.readFileSync(joinPath(own, rel))); } catch { return `${rel} in the tool's folder could not be read`; }
    if (got !== want) return `${rel} has CHANGED since the manifest was sealed (re-run prompit_sign.ts tool)`;
  }
  for (const rel of Object.keys(m.files)) {
    if (!listed.files.includes(rel)) return `${rel}, listed in the tool's sealed manifest, is not in its folder; re-seal this tool (prompit_sign.ts tool)`;
  }
  return null;
}

/** Run one tool as a scoped child: the manifest's allowlist and nothing
 *  else, the tool's own folder readable, the arguments on stdin. */
export async function runOperatorTool(m: ToolManifest, args: string, signal?: AbortSignal): Promise<SandboxRunResult> {
  const own = joinPath(TOOLS_DIR, m.name);
  const script = joinPath(own, m.script);
  const reads = [own, ...m.allow_read].filter((p, i, a) => a.indexOf(p) === i);
  // v12.75 (review F10): judged again where the flags are made. A comma splits a grant into a list, and `C:\Books, Drafts`
  // grants `C:\Books`.
  const comma = [...reads, ...m.allow_write].find((p) => p.includes(","));
  if (comma !== undefined) return { ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error: `${m.name}: "${comma}" has a comma in its path, which Deno reads as a list separator, so the tool was not run` };
  const flags = [
    `--v8-flags=--max-old-space-size=${SANDBOX_MEM_MB}`,
    "--no-prompt",
    `--allow-read=${reads.join(",")}`,
    ...(m.allow_write.length ? [`--allow-write=${m.allow_write.join(",")}`] : []),
    "--deny-net", "--deny-run", "--deny-env", "--deny-sys", "--deny-ffi", "--allow-import=127.0.0.1:1",
    // v12.69 (S13): a tool's arguments are the model's, and an npm: import is fetched past every flag above without this.
    "--no-npm",
    // Audit S16.1: no config file found by walking up from the tool's folder (the install's own deno.json is above it):
    // an import map there would decide what the sealed script's imports are.
    "--no-config",
  ];
  // Re-hashed HERE, not only at loadTools (v11.50). The seal was checked once
  // when the run started, so a script edited or swapped while a long loop was
  // going ran unchecked for the rest of it — the gap between the check and the
  // use, on the one path whose whole premise is "only a sealed script runs".
  try {
    if (sha256HexBytes(Deno.readFileSync(script)) !== m.script_sha256) {
      return { ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error: `${m.name}: the script has CHANGED since the manifest was sealed; re-run prompit_sign.ts tool` };
    }
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error: `${m.name}: the script could not be read: ${redactSecrets(String(e))}` };
  }
  // Audit S16.3: and every other file in its folder, here too, for the same reason.
  const folder = await toolFolderRefusal(own, m);
  if (folder) return { ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error: `${m.name}: ${folder}` };
  const r = await spawnScoped(["run", ...flags, script], own, args.slice(0, TOOL_ARGS_MAX), m.timeout_ms, signal, SANDBOX_RUN_OUTPUT_CAP);
  if (r.spawnError) return { ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error: r.spawnError };
  return { ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
}
