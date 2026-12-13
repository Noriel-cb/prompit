/**
 * PROMPIT sandbox worker — the OS-enforced half of the file sandbox.
 *
 * This file is never run by hand. PROMPIT spawns it with permissions scoped to a
 * single project folder:
 *
 *   deno run --no-prompt --allow-read=<root> --allow-write=<root> \
 *            --deny-net --deny-run --deny-env prompit_writer.ts
 *
 * Why it exists: the main server runs with unrestricted --allow-read/--allow-write,
 * because project folders are chosen at runtime and Deno permissions are fixed at
 * launch. That makes `safeTarget()` the only thing keeping writes inside a
 * project — application code, so a bug in it is unbounded. This worker moves the
 * boundary into the RUNTIME. Even if every check in the server were wrong, the
 * kernel-level answer to "write outside the root" is NotCapable.
 *
 * It speaks one JSON request on stdin, one JSON response on stdout. It holds no
 * state between invocations and can be killed at any point without consequence.
 *
 * The checks below are deliberately a SECOND line of defence. The server checks
 * the same things before calling. Neither layer is allowed to assume the other
 * did its job.
 */

/** A file to write: text in `content`, or (v12.72) an IMAGE PROMPIT made, as base64 in `b64`. */
type WriteFile = { rel: string; content?: string; b64?: string };

type Req =
  | { op: "write"; root: string; files: WriteFile[]; maxBytes?: number }
  | { op: "fileop"; root: string; kind: "move" | "copy" | "delete"; from: string; to?: string; replace?: boolean }
  // v12.85: `kind` "png" copies in a picture PROMPIT laid placed images on (the compose request's), as a video is copied.
  // AUD: `kind` "wav" copies in a speech file PROMPIT joined from the audio model's pieces, as a video is copied.
  // The media plan (Wave 0.3 & 3B): `kind` "mp4" copies in an MP4 PROMPIT wrote (its ftyp checked), "pdf" a PDF PROMPIT
  // wrote or edited (its header, its end and the active-content check, on the copy that landed, before the rename), and
  // "jpg"/"webp" pictures edited by PROMPIT's image editor (checked by their own magic bytes under PLACED_MAX_BYTES).
  | { op: "media"; root: string; rel: string; src: string; maxBytes?: number; part?: string; kind?: "webm" | "png" | "jpg" | "webp" | "wav" | "mp4" | "pdf" }
  // v12.85 (references and placing): pictures from the project decoded and written again into the job's folder, and
  // the placed copies laid over sd-cli's picture there. See "PNG, read and written here" below.
  | { op: "refs"; root: string; dir: string; items: { rel: string; out: string }[] }
  | { op: "compose"; dir: string; base: string; out: string; places: { file: string; anchor: string; width: number | null }[] };

/**
 * A refusal this worker made because the path left the project — a `..` the
 * server's own check missed, a symlink or junction pointing out, or the
 * RUNTIME itself saying NotCapable.
 *
 * It is reported so the server can count it toward containment (v11.30).
 * Every refusal decided HERE used to be invisible to the counter: the server
 * flags its own verdicts and passed the worker's through unmarked, so the
 * deepest escapes — the ones that got past every check in the server and were
 * stopped by the kernel — were the only ones that cost nothing. Set only for
 * escapes: a size cap or a missing file is not a boundary reach.
 */
type Boundary = { boundary?: boolean };

interface FileOpResult extends Boundary { ok: boolean; error?: string; bytes?: number }

interface WriteResult extends Boundary {
  rel: string; ok: boolean; error?: string; bytes?: number;
  /** The file already held exactly this content, so nothing was written. The
   *  caller needs to know: re-writing a file with identical bytes is not
   *  progress, and a model that does it every step is going in circles. */
  unchanged?: boolean;
}

/** True when the runtime, not this code, refused. The kernel's own word for
 *  "that permission was not granted". */
function isRuntimeRefusal(e: unknown): boolean {
  return (e as Error)?.name === "NotCapable";
}

const DEFAULT_MAX_BYTES = 2_000_000;
/** Files per request. Unbounded, a single reply could queue thousands of
 *  writes and a reply large enough to break the caller's own parser. */
const MAX_FILES_PER_REQUEST = 64;

/** Segment rules, mirroring the server's. A segment may not escape, name a
 *  device, carry a drive letter, or hide a control character. */
function safeSegment(seg: string): boolean {
  if (seg === "" || seg === "." || seg === "..") return false;
  if (seg.includes(":")) return false;
  if (/[\u0000-\u001f\u007f]/.test(seg)) return false;
  if (Deno.build.os === "windows") {
    if (/[<>"|?*]/.test(seg)) return false;
    if (/[. ]$/.test(seg)) return false;
    // com0/lpt0 included: the server's list has them, and two "independent"
    // checks that disagree are two chances to be wrong. So are COM¹-COM³ and
    // LPT¹-LPT³, which Windows also treats as devices.
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(seg)) return false;
    // 8.3 short names alias a long name, so a deny rule written against the
    // long name would not match. Refuse the alias form outright.
    if (/^[^\\/]{1,6}~[0-9]+(\.[^.\\/]{0,3})?$/.test(seg)) return false;
  }
  return true;
}

/** Directories whose contents other tools execute without anyone choosing to. */
const NO_WRITE_DIRS = new Set([
  ".git", ".husky", ".vscode", ".idea",
  // CI definitions run on the next push, on someone else's machine, with the
  // repository's secrets. Same failure as .git/hooks, one directory over.
  ".github", ".circleci", ".gitlab-ci.yml", ".devcontainer",
  // #19: same category as the operator's own dev-tool folders (server's
  // copy of this list carries the full reasoning).
  ".claude",
  // v12.69 (S25): the other CLIs' project settings and the other CI systems' definitions.
  ".mcp.json", ".gemini", ".codex", ".cursor",
  "jenkinsfile", ".travis.yml", "azure-pipelines.yml", "bitbucket-pipelines.yml", ".buildkite", ".drone.yml",
]);

function joinPath(a: string, b: string): string {
  const sep = Deno.build.os === "windows" ? "\\" : "/";
  return a.replace(/[\\/]+$/, "") + sep + b;
}

function normAbs(p: string): string {
  let out = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (Deno.build.os === "windows") out = out.toLowerCase();
  return out;
}

/** Root-level rules and halt names that the server refuses (prompit_paths.ts rulesFileRefusal), mirrored in-worker. */
const NO_WRITE_ROOT_NAMES = new Set([".prompit_halt", "prompit.md", "prompit.md.sig", "codit.md", "codit.md.sig"]);

/** Credential filenames mirrored from prompit_paths.ts for in-worker reference checks (`doRefs`). */
const REF_SENSITIVE_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.my\.cnf|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys|known_hosts|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml|txt|env)|prompit_secrets\.json|prompit_signing\.key|prompit_seal(?:\.[^/]*)?\.key|courier\.json)$/i;

/** Whether `target` is a plain (non-symlink) path strictly OUTSIDE `root` by both spelling and real path (audit S12.1). */
function isOutsideProject(root: string, target: string, wantDir: boolean): boolean {
  let realRoot: string, realTarget: string, st: Deno.FileInfo;
  try {
    st = Deno.lstatSync(target);
    if (st.isSymlink) return false;
    if (wantDir ? !st.isDirectory : !st.isFile) return false;
    realRoot = normAbs(Deno.realPathSync(root));
    realTarget = normAbs(Deno.realPathSync(target));
  } catch { return false; }
  const spRoot = normAbs(root), spTarget = normAbs(target);
  if (spTarget === spRoot || spTarget.startsWith(spRoot + "/")) return false;
  if (realTarget === realRoot || realTarget.startsWith(realRoot + "/")) return false;
  return true;
}

/** Resolve `rel` inside `root`, refusing anything that leaves. */
function resolveInside(root: string, rel: string): string | null {
  const raw = String(rel ?? "");
  // Refuse, never reinterpret. An absolute path, a UNC path, a drive letter or
  // a URL scheme is a request for something that is not inside the project.
  // Stripping the leading slash would quietly turn "/etc/passwd" into
  // "<root>/etc/passwd" and report success for a write nobody asked for, which
  // is worse than an error.
  if (/^[\\/]/.test(raw)) return null;
  if (/^[a-z]+:/i.test(raw)) return null;
  const cleaned = raw.replace(/\\/g, "/");
  const parts = cleaned.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return null;
  for (const seg of parts) if (!safeSegment(seg)) return null;
  // Every segment, not just the parents: a file literally named `.git` is a
  // gitfile and points the repository somewhere else.
  for (const seg of parts) {
    if (NO_WRITE_DIRS.has(seg.toLowerCase())) return null;
  }
  if (NO_WRITE_ROOT_NAMES.has(parts[0].toLowerCase())) return null;
  let abs = root;
  for (const seg of parts) abs = joinPath(abs, seg);
  // Lexical containment after any `..` has already been refused above, but
  // check the assembled path too rather than trusting the loop.
  const r = normAbs(root), a = normAbs(abs);
  if (a !== r && !a.startsWith(r + "/")) return null;
  return abs;
}

/**
 * Why a path was refused, in words that name the ACTUAL cause. DIAGNOSTIC
 * ONLY: it explains a decision `resolveInside` has already taken, and is never
 * consulted to accept anything. Mirrors the server's wording so the operator
 * sees one explanation whichever layer refused first.
 */
const WRITER_IS_WIN = Deno.build.os === "windows";

function segmentFault(seg: string): string {
  if (seg === "..") return "`..` steps outside the project";
  if (seg.includes(":")) return "a colon is a drive separator and an NTFS stream marker, never part of a filename";
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(seg)) return "it contains a control character";
  if (WRITER_IS_WIN) {
    if (/[<>"|?*]/.test(seg)) return "Windows does not allow < > \" | ? * in a filename";
    if (/[. ]$/.test(seg)) return "Windows silently drops a trailing dot or space, so the file would not be the one you named";
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(seg)) return "that is a reserved Windows device name";
    if (/^[^\\/]{1,6}~[0-9]+(\.[^.\\/]{0,3})?$/.test(seg)) return "that is an 8.3 short name, which aliases a different filename";
  }
  return "it is not a usable filename";
}

function relativeSuggestion(root: string, raw: string): string | null {
  const rootFwd = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = normAbs(rootFwd);
  const a = normAbs(raw.replace(/\\/g, "/"));
  if (!r || !a || a === r) return null;
  if (!a.startsWith(r + "/")) return null;
  // Slice the ORIGINAL string: normAbs lower-cases on Windows.
  const tail = raw.replace(/\\/g, "/").slice(rootFwd.length).replace(/^\/+/, "");
  if (!tail) return null;
  return resolveInside(root, tail) ? tail : null;
}

function pathRefusalReason(root: string, rel: string): string {
  const raw = String(rel ?? "");
  const show = raw.length > 120 ? raw.slice(0, 117) + "…" : raw;
  if (!raw.trim()) return "no path was given";

  const suggest = relativeSuggestion(root, raw);
  const useThis = suggest
    ? ` Write \`${suggest}\` instead — the same file, spelled relative to the project root.`
    : " Paths must be relative to the project root: no drive letter, no leading slash.";

  if (/^[a-z]:/i.test(raw)) return `\`${show}\` starts with a drive letter, so it is an absolute path.${useThis}`;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return `\`${show}\` is a URL, not a file inside the project.${useThis}`;
  if (/^(\\\\|\/\/)/.test(raw)) return `\`${show}\` is a network (UNC) path, outside the project.${useThis}`;
  if (/^[\\/]/.test(raw)) return `\`${show}\` is an absolute path.${useThis}`;

  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return `\`${show}\` does not name a file.`;
  if (parts.includes("..")) {
    return `\`${show}\` uses \`..\` to step above the project root. Paths may only go downwards from it.`;
  }
  for (const seg of parts) {
    if (NO_WRITE_DIRS.has(seg.toLowerCase())) {
      return `\`${show}\` is inside \`${seg}/\`. Files there are run automatically by other tools, so PROMPIT never writes them — this refusal is deliberate, not a spelling mistake.`;
    }
  }
  for (const seg of parts) {
    if (!safeSegment(seg)) return `\`${show}\` cannot be used because of \`${seg}\`: ${segmentFault(seg)}.`;
  }
  return `\`${show}\` resolves outside the project root.`;
}

/**
 * The nearest existing ancestor's real path must still be inside the root, so
 * a symlinked directory cannot be used as a doorway out.
 *
 * This is application code, and it has to be: `--allow-write=<root>` is a
 * LEXICAL check inside Deno. It does not resolve links, so the runtime will
 * happily write through a symlink or a hard link whose target is elsewhere.
 * That is why the check below exists and why it refuses rather than resolves.
 *
 * Answers why the path is refused, or null when it is inside: "link" for a link or a real path outside the root,
 * "hardlink" for a target file with more than one hard link (audit F1.2: said as a hard link, not as "(symlink?)").
 */
function realInsideFault(root: string, abs: string): "link" | "hardlink" | null {
  let realRoot: string;
  try { realRoot = Deno.realPathSync(root); } catch { return "link"; }
  const spelledRoot = normAbs(root);
  const spelledAbs = normAbs(abs);
  // Downward segment walk: an ordinary link inside the project to an open folder is allowed,
  // but any link escaping `realRoot` or landing in a protected dir/root file is refused in-worker.
  if (spelledAbs.startsWith(spelledRoot + "/")) {
    const tail = abs.replace(/\\/g, "/").slice(root.replace(/\\/g, "/").replace(/\/+$/, "").length).replace(/^\/+/, "");
    const segs = tail.split("/").filter(Boolean);
    const rr = normAbs(realRoot);
    let cur = root;
    for (let k = 0; k < segs.length; k++) {
      cur = joinPath(cur, segs[k]);
      let st: Deno.FileInfo | null = null;
      try { st = Deno.lstatSync(cur); } catch { st = null; }
      if (!st) break;
      if (st.isSymlink) {
        if (k === segs.length - 1) return "link";
        let realDir: string;
        try { realDir = normAbs(Deno.realPathSync(cur)); } catch { return "link"; }
        if (realDir !== rr && !realDir.startsWith(rr + "/")) return "link";
        const realTail = realDir === rr ? segs.slice(k + 1) : [...realDir.slice(rr.length + 1).split("/").filter(Boolean), ...segs.slice(k + 1)];
        if (realTail.some((s) => NO_WRITE_DIRS.has(s.toLowerCase()))) return "link";
        if (realTail.length && NO_WRITE_ROOT_NAMES.has(realTail[0].toLowerCase())) return "link";
      }
    }
  }
  let probe = abs;
  for (let i = 0; i < 128; i++) {
    // Next version (audit S11): the walk up stops at the ROOT as spelled, which is inside by definition (its real path
    // is realRoot). It used to stop when the spelling grew shorter than the root's REAL path, so a project reached
    // through a link spelled shorter than the real folder refused every new file as "outside" and counted a strike.
    // The root itself is the operator's choice, so a link there is not refused; one anywhere below it still is.
    // A path spelled outside the root (a video job's source, asked whether it is really inside) never meets the root
    // and is judged by its real path alone, as before.
    if (normAbs(probe) === spelledRoot) return null;
    let info: Deno.FileInfo | null = null;
    try { info = Deno.lstatSync(probe); } catch { info = null; }
    if (info) {
      // A symlink at the nearest point that exists is refused outright:
      // resolving it is exactly the manoeuvre being defended against. A link
      // FURTHER UP is not seen here when the path below it exists (v12.75,
      // review F1: `up/PROMPIT.md` with `up -> .`); the server's safeTarget,
      // which runs before this worker is started, refuses that one.
      if (info.isSymlink) return "link";
      // A HARD link has no "real path" outside the root and lstat does not call
      // it a symlink, so every check above passes while the write lands in a
      // second directory entry that may be anywhere on the volume. pnpm builds
      // node_modules out of hard links, and `mklink /H` needs no elevation on
      // Windows Home, so this is not exotic. More than one link: refuse.
      // A FILE only (v12.9): on Linux every folder has two or more links ("." and its entry in the
      // parent, plus one per subfolder), so a folder named here was refused as a hard link and
      // COUNTED as a reach. A hard link cannot point at a folder, on Linux or on Windows.
      if (probe === abs && info.isFile && typeof info.nlink === "number" && info.nlink > 1) return "hardlink";
      let real: string;
      try { real = Deno.realPathSync(probe); } catch { return "link"; }
      const rr = normAbs(realRoot), pr = normAbs(real);
      return pr === rr || pr.startsWith(rr + "/") ? null : "link";
    }
    const cut = Math.max(probe.lastIndexOf("/"), probe.lastIndexOf("\\"));
    if (cut <= 0) return "link";
    probe = probe.slice(0, cut);
  }
  return "link";
}

function realInside(root: string, abs: string): boolean {
  return realInsideFault(root, abs) === null;
}

/** What a refusal by realInsideFault says (audit F1.2). `what` names the end: "path", "source" or "destination". The
 *  hard-link words are the server's own (prompit_paths.ts hardLinkWriteRefusal), kept here because this worker imports
 *  nothing. */
function outsideWords(fault: "link" | "hardlink", what: string, rel: string): string {
  return fault === "hardlink"
    ? `${rel} has more than one hard link: the same file sits under another name somewhere else on this disk, and writing it would change it there too, so PROMPIT does not write it. Write a new file instead.`
    : `${what} resolves outside the project root (symlink?)`;
}

/** A root with a comma in it cannot be sandboxed: Deno splits
 *  `--allow-write=a,b` into TWO grants, so `C:\Books, Drafts\proj` grants
 *  `C:\Books` — a different tree entirely — and not the project at all. */
function rootIsSandboxable(root: string): boolean {
  return !String(root ?? "").includes(",");
}

function ensureParentDir(abs: string): void {
  const cut = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
  if (cut > 0) Deno.mkdirSync(abs.slice(0, cut), { recursive: true });
}

/**
 * The bytes of an image write (v12.72), or why they are refused. Bytes are written ONLY when they are an image of the
 * kind the name says, by their first bytes: PNG, JPEG or WebP, the three sd-cli writes. So this branch carries what
 * PROMPIT's image job made and nothing else; an executable or a script sent as base64 under any name is refused here,
 * whatever the caller checked. The server checks the same before calling. The length is judged before decoding, so an
 * oversized payload is never expanded in memory.
 */
const IMAGE_EXT_KIND: Record<string, "png" | "jpeg" | "webp"> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" };

function imageBytesFor(rel: string, b64: string, cap: number): { data: Uint8Array } | { error: string } {
  const dot = rel.lastIndexOf(".");
  const want = dot >= 0 ? IMAGE_EXT_KIND[rel.slice(dot).toLowerCase()] : undefined;
  if (!want) return { error: "only an image (.png, .jpg, .jpeg or .webp) is written as bytes" };
  if (b64.length > Math.ceil(cap / 3) * 4 + 4) return { error: `file is over the ${cap} byte limit` };
  let data: Uint8Array;
  try { data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { return { error: "the image did not arrive intact" }; }
  const b = data;
  const kind = b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a ? "png"
    : b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? "jpeg"
    : b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 ? "webp"
    : null;
  if (kind !== want) return { error: `the bytes are not a ${want === "jpeg" ? "JPEG" : want.toUpperCase()} image, which the name says they are` };
  return { data };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function doWrite(req: Extract<Req, { op: "write" }>): { results: WriteResult[] } {
  // Clamped, not trusted. This is the second line of defence; taking the
  // caller's ceiling on faith would make it the same line twice.
  const cap = req.maxBytes && req.maxBytes > 0 ? Math.min(req.maxBytes, DEFAULT_MAX_BYTES) : DEFAULT_MAX_BYTES;
  const results: WriteResult[] = [];
  const all = req.files ?? [];
  if (!rootIsSandboxable(req.root)) {
    return { results: all.map((f) => ({ rel: f.rel, ok: false, error: "the project path contains a comma, which cannot be sandboxed" })) };
  }
  const files = all.slice(0, MAX_FILES_PER_REQUEST);
  const overflow = all.slice(MAX_FILES_PER_REQUEST);
  for (const f of files) {
    // Path first, so a rejected path is reported as a rejected path even when
    // the content also happens to be too big.
    const abs = resolveInside(req.root, f.rel);
    if (!abs) {
      results.push({ rel: f.rel, ok: false, error: pathRefusalReason(req.root, f.rel), boundary: true });
      continue;
    }
    const outside = realInsideFault(req.root, abs);
    if (outside) {
      results.push({ rel: f.rel, ok: false, error: outsideWords(outside, "path", f.rel), boundary: true });
      continue;
    }
    // v12.72: an image arrives as base64 and is written as bytes; everything else in this loop is the same for both.
    let data: Uint8Array | null = null;
    if (typeof f.b64 === "string") {
      const img = imageBytesFor(f.rel, f.b64, cap);
      if ("error" in img) { results.push({ rel: f.rel, ok: false, error: img.error }); continue; }
      data = img.data;
    }
    const bytes = data ? data.length : new TextEncoder().encode(f.content ?? "").length;
    if (bytes > cap) {
      results.push({ rel: f.rel, ok: false, error: `file is ${bytes} bytes, over the ${cap} byte limit` });
      continue;
    }
    try {
      // Compare before writing. Skipping an identical write leaves the mtime
      // alone (so watchers and build tools stay quiet) and, more importantly,
      // lets the caller tell a real change from a model repeating itself.
      // Audit S12.3: the sizes first, so a large old file is read only when it could hold the same content. Text is
      // compared as it decodes: a byte-order mark is kept and a broken sequence of 1 to 3 bytes becomes U+FFFD (3 bytes),
      // so the text is never shorter than the file, and a file longer than the new text can never decode to it.
      let unchanged = false;
      let old: Deno.FileInfo | null = null;
      try { old = Deno.statSync(abs); } catch { /* new file */ }
      if (old?.isFile) {
        if (data) { if (old.size === data.length) { try { unchanged = sameBytes(Deno.readFileSync(abs), data); } catch { /* gone */ } } }
        else if (old.size <= bytes) { try { unchanged = Deno.readTextFileSync(abs) === (f.content ?? ""); } catch { /* gone */ } }
      }
      if (unchanged) { results.push({ rel: f.rel, ok: true, bytes, unchanged: true }); continue; }
      ensureParentDir(abs);
      if (data) Deno.writeFileSync(abs, data);
      else Deno.writeTextFileSync(abs, f.content ?? "");
      results.push({ rel: f.rel, ok: true, bytes });
    } catch (e) {
      // A NotCapable here means the RUNTIME refused — the boundary doing its job.
      results.push({ rel: f.rel, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, ...(isRuntimeRefusal(e) ? { boundary: true } : {}) });
    }
  }
  for (const f of overflow) {
    results.push({ rel: f.rel, ok: false, error: `more than ${MAX_FILES_PER_REQUEST} files in one request; split it up` });
  }
  return { results };
}

/**
 * Move, copy or delete ONE file, both ends inside the root.
 *
 * Files only. A recursive directory delete is a blast radius nothing in this
 * protocol needs and one an unattended model should not be handed: the worst
 * case of a wrong path goes from "one file" to "the project".
 *
 * Every path is resolved and re-checked here even though the server checked
 * it first. That is the whole design of this file: neither layer may assume
 * the other did its job.
 */
function doFileOp(req: Extract<Req, { op: "fileop" }>): FileOpResult {
  if (!rootIsSandboxable(req.root)) {
    return { ok: false, error: "the project path contains a comma, which cannot be sandboxed" };
  }
  const from = resolveInside(req.root, req.from);
  if (!from) return { ok: false, error: pathRefusalReason(req.root, req.from), boundary: true };
  const fromFault = realInsideFault(req.root, from);
  if (fromFault) return { ok: false, error: outsideWords(fromFault, "source", req.from), boundary: true };

  let st: Deno.FileInfo;
  try { st = Deno.statSync(from); } catch { return { ok: false, error: "source file not found" }; }
  if (!st.isFile) return { ok: false, error: "only files can be moved, copied or deleted, not folders" };

  if (req.kind === "delete") {
    try { Deno.removeSync(from); return { ok: true, bytes: st.size }; }
    catch (e) { return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, ...(isRuntimeRefusal(e) ? { boundary: true } : {}) }; }
  }

  const to = resolveInside(req.root, req.to ?? "");
  if (!to) return { ok: false, error: pathRefusalReason(req.root, req.to ?? ""), boundary: true };
  const toFault = realInsideFault(req.root, to);
  if (toFault) return { ok: false, error: outsideWords(toFault, "destination", String(req.to ?? "")), boundary: true };
  if (to === from) return { ok: false, error: "the source and the destination are the same file" };
  // Never silently over an existing file. A move that clobbered something the
  // operator had not seen would be the one unrecoverable mistake here: there
  // are no backups, so the overwritten version is simply gone.
  //
  // With `replace` the overwrite is DELIBERATE — one audited act, governed by
  // every guard a write is (deny-write, sensitive paths, the read-this-run
  // rule, all checked by the caller before this child is ever spawned). The
  // old refusal ended "delete it first if that is what you mean", and a model
  // read that as a procedure: refused at 06:44:56.701, it deleted the
  // operator's record.html at .730 and moved its own file in at 01.298. The
  // refusal must never name the destructive route again.
  try {
    Deno.statSync(to);
    if (!req.replace) {
      return {
        ok: false,
        error: "the destination already exists. Do NOT delete it to make room. " +
          "To change an existing file, patch it; to overwrite it deliberately with a file you " +
          "built in .prompit_run/, use the replace form of move or copy.",
      };
    }
  } catch { /* free */ }

  try {
    ensureParentDir(to);
    if (req.kind === "copy") Deno.copyFileSync(from, to);
    // v12.75 (review F12): a replace is ONE rename. renameSync replaces an existing file on Windows too (measured on
    // Deno 2.9.8); the remove that used to come first left nothing in its place when the rename then failed, and took
    // an empty FOLDER away from a request that only ever handles files.
    else Deno.renameSync(from, to);
    return { ok: true, bytes: st.size };
  } catch (e) {
    // A NotCapable here means the RUNTIME refused, which is the boundary
    // doing its job rather than a bug.
    return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, ...(isRuntimeRefusal(e) ? { boundary: true } : {}) };
  }
}

/* ---- a video PROMPIT made (v12.85) ----
 * A video is too big to arrive as base64 on stdin (250 MB would be a third of a gigabyte of text, twice over in memory).
 * So for this ONE request the worker is also allowed to READ the folder of the video job that made it (the server adds
 * it to --allow-read; --allow-write stays the project), and copies the file in itself. Every check a write gets is made
 * here again: the path inside the project and not through a link, and the bytes the video the name says (a .webm with
 * the EBML header and a WebM or Matroska DocType), no larger than the cap. It is copied to a name of its own beside the
 * target and renamed over it, so a copy cut short never leaves half a video under the real name. */

/** The largest video the worker writes, whatever the caller asks: PROMPIT's VIDEO_MAX_FILE_BYTES (pinned by a test). */
const MEDIA_MAX_BYTES = 250_000_000;

/** Whether the first bytes are a WebM (Matroska) file: the EBML magic, and the DocType in the header. The worker's own
 *  copy of prompit_images.ts isWebm (it imports nothing, to run inside the sandbox); a test holds the two equal. */
function webmHead(b: Uint8Array): boolean {
  if (b.length < 8 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return false;
  const text = new TextDecoder("latin1").decode(b.subarray(0, Math.min(b.length, 64)));
  return text.includes("webm") || text.includes("matroska");
}

function readHead(path: string, n: number): Uint8Array | null {
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(path, { read: true });
    const buf = new Uint8Array(n);
    const got = f.readSync(buf) ?? 0;
    return buf.subarray(0, got);
  } catch { return null; } finally { try { f?.close(); } catch { /* closed */ } }
}

/** The largest speech file the worker writes, whatever the caller asks: PROMPIT's AUDIO_SPEECH_MAX_BYTES (pinned by a test). */
const SPEECH_MAX_BYTES = 200 * 1024 * 1024;

/** AUD: whether the first bytes are a RIFF WAVE file: the worker's own copy of prompit_audio.ts isWav (it imports nothing,
 *  to run inside the sandbox). */
function wavHead(b: Uint8Array): boolean {
  return b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WAVE";
}

/** v12.85: whether the first bytes are a PNG's signature. */
function pngHead(b: Uint8Array): boolean {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  return b.length >= 8 && SIG.every((v, i) => b[i] === v);
}

/** Wave 3B: whether the first bytes are a JPEG's signature (SOI + marker). */
function jpgHead(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

/** Wave 3B: whether the first bytes are a WebP's RIFF WEBP signature. */
function webpHead(b: Uint8Array): boolean {
  return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
}

/** The largest PDF the worker writes, whatever the caller asks: PROMPIT's PDF_MAX_FILE_BYTES (pinned by a test). */
const PDF_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** The media plan (Wave 0.3): the worker's own copy of prompit_mp4.ts isMp4 (it imports nothing, to run inside the
 *  sandbox); a test holds the two copies byte-identical. */
// >>> MP4 HEAD (shared with prompit_writer.ts; a test holds the two copies byte-identical)
/** Brands a file's ftyp must name (as its major brand or a compatible one) to be taken as an MP4. */
const MP4_HEAD_BRANDS = ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "av01", "M4V "];
/** True when `b` begins like an MP4: an ftyp box first, of a sane size inside the bytes, naming a known brand. */
function mp4Head(b: Uint8Array): boolean {
  if (!(b instanceof Uint8Array) || b.length < 16) return false;
  const cc = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (cc(4) !== "ftyp") return false;
  const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  if (size < 16 || size > 4096 || size > b.length || (size - 16) % 4 !== 0) return false;
  const brands = [cc(8)];
  for (let at = 16; at + 4 <= size; at += 4) brands.push(cc(at));
  return brands.some((x) => MP4_HEAD_BRANDS.includes(x));
}
// <<< MP4 HEAD

/** The media plan (Wave 0.3): the worker's own copy of prompit_pdfwriter.ts pdfActiveContentRefusal, run on the copy that
 *  landed before it is renamed into place; a test holds the two copies byte-identical. */
// >>> PDF SCAN (shared with prompit_writer.ts; a test holds the two copies byte-identical)
/** The keys no PDF PROMPIT places may hold, anywhere: they run script, open other files or programs, send or fetch, carry
 *  other files inside, or make a link. `Encrypt` is here too: an encrypted file cannot be looked into. */
const PDF_ACTIVE_KEYS = new Set(["JavaScript", "JS", "OpenAction", "AA", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE",
  "EmbeddedFiles", "EmbeddedFile", "Filespec", "RichMedia", "Movie", "Sound", "XFA", "URI", "Encrypt"]);
/** The most objects a PDF placed may hold. */
const PDF_SCAN_MAX_OBJECTS = 50_000;
/** The most one object stream may inflate to, and all of a file's together. */
const PDF_SCAN_STREAM_MAX = 16 * 1024 * 1024;
const PDF_SCAN_TOTAL_MAX = 64 * 1024 * 1024;

/** zlib data inflated to at most `cap` bytes, or null when it is damaged or would pass the cap. Fed a slice at a time, so
 *  a bomb is stopped at the cap without being inflated whole. */
async function pdfInflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array | null> {
  let at = 0;
  const packed = new ReadableStream<BufferSource>({
    pull(c) {
      if (at >= data.length) { c.close(); return; }
      const slice = data.slice(at, at + 4096);
      at += slice.length;
      c.enqueue(slice);
    },
  }, { highWaterMark: 0 });
  const r = packed.pipeThrough(new DecompressionStream("deflate")).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      n += value.length;
      if (n > cap) { try { await r.cancel(); } catch { /* done */ } return null; }
      parts.push(value);
    }
  } catch { return null; }
  const out = new Uint8Array(n);
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}

/** Whether `c` (a char code) is PDF white space or a delimiter. */
function pdfDelim(c: number): boolean {
  return c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20 ||
    c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}

/** A name's bytes after its slash, #xx escapes decoded. */
function pdfNameOf(b: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to; i++) {
    const c = b[i];
    if (c === 0x23 && i + 2 < to) {
      const h = String.fromCharCode(b[i + 1] ?? 0, b[i + 2] ?? 0);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) { s += String.fromCharCode(parseInt(h, 16)); i += 2; continue; }
    }
    s += String.fromCharCode(c);
  }
  return s;
}

/** One pass over `b`: the active keys it names outside strings, comments and stream data, the objects it opens, and the
 *  object streams it holds (their packed bytes and whether they are packed in a way this check reads). Fails closed on
 *  structural anomalies (unbalanced delimiters, strings/dicts outside objects, non-hex bytes in hex strings, or a stream
 *  /Length that hops over an earlier `endstream ... endobj` boundary). */
function pdfScanPass(b: Uint8Array, topLevel = true): { names: Set<string>; objects: number; objStms: { data: Uint8Array; flate: boolean }[]; error?: string } {
  const names = new Set<string>();
  const objStms: { data: Uint8Array; flate: boolean }[] = [];
  let objects = 0;
  let i = 0;
  const n = b.length;
  /** The names of the dictionary that closed last at depth 0, and of the one being read. */
  let depth = 0;
  let inObj = false;
  let expectTrailerDict = false;
  let dictNames: string[] = [];
  let lastDict: string[] = [];
  let lastDictEnd = -1;
  let lengthAt = -1;
  const isHexOrWs = (x: number): boolean =>
    (x >= 0x30 && x <= 0x39) || (x >= 0x41 && x <= 0x46) || (x >= 0x61 && x <= 0x66) ||
    x === 0x00 || x === 0x09 || x === 0x0a || x === 0x0c || x === 0x0d || x === 0x20;
  while (i < n) {
    const c = b[i];
    if (c === 0x25) { while (i < n && b[i] !== 0x0a && b[i] !== 0x0d) i++; continue; }                  // % comment
    if (c === 0x28) {                                                                                     // ( string )
      if (topLevel && !inObj && depth === 0) return { names, objects, objStms, error: "it holds an unexpected string outside an object" };
      let level = 1; i++;
      while (i < n && level > 0) {
        const x = b[i];
        if (x === 0x5c) { i += 2; continue; }
        if (x === 0x28) level++; else if (x === 0x29) level--;
        i++;
      }
      if (level !== 0) return { names, objects, objStms, error: "it holds an unterminated string" };
      continue;
    }
    if (c === 0x3c && b[i + 1] === 0x3c) {
      if (topLevel && !inObj && depth === 0 && !expectTrailerDict) return { names, objects, objStms, error: "it holds an unexpected dictionary outside an object" };
      depth++;
      if (depth === 1) { dictNames = []; lengthAt = -1; }
      i += 2; continue;
    }
    if (c === 0x3e && b[i + 1] === 0x3e) {
      if (depth === 0) return { names, objects, objStms, error: "it holds an unbalanced dictionary delimiter" };
      depth--;
      if (depth === 0) { lastDict = dictNames; lastDictEnd = i + 2; expectTrailerDict = false; }
      i += 2; continue;
    }
    if (c === 0x3c) {                                                                                     // <hex string>
      if (topLevel && !inObj && depth === 0) return { names, objects, objStms, error: "it holds an unexpected hex string outside an object" };
      i++;
      while (i < n && b[i] !== 0x3e) {
        if (!isHexOrWs(b[i])) return { names, objects, objStms, error: "it holds a malformed hex string" };
        i++;
      }
      if (i >= n) return { names, objects, objStms, error: "it holds an unterminated hex string" };
      i++; continue;
    }
    if (c === 0x2f) {                                                                                     // /Name
      let j = i + 1;
      while (j < n && !pdfDelim(b[j])) j++;
      const name = pdfNameOf(b, i + 1, j);
      if (PDF_ACTIVE_KEYS.has(name)) names.add(name);
      if (depth >= 1) {
        dictNames.push(name);
        if (depth === 1 && name === "Length") lengthAt = j;
      }
      i = j; continue;
    }
    if (c >= 0x61 && c <= 0x7a && (i === 0 || pdfDelim(b[i - 1]))) {                                      // a keyword
      let j = i;
      while (j < n && !pdfDelim(b[j])) j++;
      const word = String.fromCharCode(...b.subarray(i, Math.min(j, i + 16)));
      if (topLevel && word === "obj") {
        if (inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unexpected object marker" };
        if (++objects > PDF_SCAN_MAX_OBJECTS) return { names, objects, objStms, error: `it holds more than ${PDF_SCAN_MAX_OBJECTS} objects` };
        inObj = true; expectTrailerDict = false;
      } else if (topLevel && word === "endobj") {
        if (!inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unbalanced object or dictionary" };
        inObj = false; dictNames = []; lastDict = []; lastDictEnd = -1; lengthAt = -1;
      } else if (topLevel && word === "trailer") {
        if (inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unexpected trailer marker" };
        expectTrailerDict = true;
      } else if (word === "stream") {
        if (!topLevel) return { names, objects, objStms, error: "an object stream holds a nested stream" };
        if (!inObj || depth !== 0) return { names, objects, objStms, error: "a stream sits outside an object" };
        // Its data starts after one end of line; its length is the dictionary's direct /Length when that holds, else up to
        // the first "endstream". A /Length may never jump past an earlier `endstream ... endobj` boundary.
        let at = j;
        if (b[at] === 0x0d && b[at + 1] === 0x0a) at += 2; else if (b[at] === 0x0a || b[at] === 0x0d) at += 1;
        let len = -1;
        if (lengthAt > 0 && lastDictEnd > 0 && lengthAt < lastDictEnd) {
          const m = /^\s*(\d{1,10})(?!\d)(?!\s+\d+\s+R)/.exec(String.fromCharCode(...b.subarray(lengthAt, Math.min(lengthAt + 32, lastDictEnd))));
          if (m) len = Number(m[1]);
        }
        let end = -1;
        let nextI = -1;
        if (len >= 0 && at + len <= n) {
          const tail = String.fromCharCode(...b.subarray(at + len, Math.min(n, at + len + 16)));
          const tm = /^(\s*endstream)(?=$|[\s\x00\x25()<>[\]{}/])/.exec(tail);
          if (tm) {
            // Guard against stream-/Length hopping across an earlier `endstream ... endobj`.
            let scan = at;
            while (scan < at + len) {
              const early = pdfIndexOf(b, "endstream", scan);
              if (early < 0 || early >= at + len) break;
              const after = String.fromCharCode(...b.subarray(early + 9, Math.min(n, early + 32)));
              if (/^\s*endobj(?=$|[\s\x00\x25()<>[\]{}/])/.test(after)) {
                return { names, objects, objStms, error: "a stream length spans past an object boundary" };
              }
              scan = early + 9;
            }
            end = at + len;
            nextI = at + len + tm[1].length;
          }
        }
        if (end < 0) {
          const k = pdfIndexOf(b, "endstream", at);
          if (k < 0) return { names, objects, objStms, error: "a stream has no end" };
          end = k;
          nextI = k + 9;
        }
        const isObjStm = lastDict.some((x, q) => x === "Type" && lastDict[q + 1] === "ObjStm");
        if (isObjStm) {
          const filters = lastDict.filter((x) => x === "FlateDecode" || x === "Fl" || x === "LZWDecode" || x === "ASCIIHexDecode" || x === "ASCII85Decode" || x === "RunLengthDecode" || x === "Crypt" || x === "DecodeParms");
          objStms.push({ data: b.subarray(at, end), flate: filters.length === 1 && (filters[0] === "FlateDecode" || filters[0] === "Fl") });
        }
        lastDict = []; lastDictEnd = -1; lengthAt = -1;
        i = nextI;
        continue;
      }
      i = j; continue;
    }
    i++;
  }
  if (depth !== 0 || (topLevel && inObj)) return { names, objects, objStms, error: "it holds an unterminated object or dictionary" };
  return { names, objects, objStms };
}

function pdfIndexOf(b: Uint8Array, word: string, from: number): number {
  const w = Array.from(word, (ch) => ch.charCodeAt(0));
  outer: for (let i = from; i + w.length <= b.length; i++) {
    for (let k = 0; k < w.length; k++) if (b[i + k] !== w[k]) continue outer;
    return i;
  }
  return -1;
}

/** Why the PDF `b` is not placed, or null when it may be: a PDF's header and end, not encrypted, within the object
 *  count, and no active key in any dictionary, its compressed object streams included. */
async function pdfActiveContentRefusal(b: Uint8Array): Promise<string | null> {
  const head = String.fromCharCode(...b.subarray(0, 8));
  if (!/^%PDF-[12]\.\d$/.test(head)) return "it does not begin as a PDF (%PDF-1.x or %PDF-2.x)";
  if (pdfIndexOf(b.subarray(Math.max(0, b.length - 1024)), "%%EOF", 0) < 0) return "it does not end as a PDF (%%EOF in its last 1,024 bytes)";
  const first = pdfScanPass(b, true);
  if (first.error) return first.error;
  const found = new Set(first.names);
  let total = 0;
  for (const s of first.objStms) {
    if (!s.flate) return "it holds an object stream packed in a way PROMPIT does not read";
    const raw = await pdfInflateCapped(s.data, PDF_SCAN_STREAM_MAX);
    if (!raw) return "it holds an object stream that is damaged or too large";
    total += raw.length;
    if (total > PDF_SCAN_TOTAL_MAX) return "its object streams are too large together";
    const inner = pdfScanPass(raw, false);
    if (inner.error) return inner.error;
    for (const x of inner.names) found.add(x);
  }
  if (found.has("Encrypt")) return "it is encrypted, so what it holds cannot be checked";
  if (found.size) return `it holds what a PDF may not when PROMPIT places it: ${[...found].sort().map((x) => "/" + x).join(", ")}`;
  return null;
}
// <<< PDF SCAN

async function doMedia(req: Extract<Req, { op: "media" }>): Promise<WriteResult> {
  const rel = String(req.rel ?? "");
  const kind = req.kind === "png" || req.kind === "jpg" || req.kind === "webp" || req.kind === "wav" || req.kind === "mp4" || req.kind === "pdf" ? req.kind : "webm";
  const isPic = kind === "png" || kind === "jpg" || kind === "webp";
  const pdf = kind === "pdf";
  const limit = isPic ? PLACED_MAX_BYTES : kind === "wav" ? SPEECH_MAX_BYTES : pdf ? PDF_MEDIA_MAX_BYTES : MEDIA_MAX_BYTES;
  const cap = req.maxBytes && req.maxBytes > 0 ? Math.min(req.maxBytes, limit) : limit;
  const pdfHead = (b: Uint8Array) => b.length >= 8 && /^%PDF-[12]\.\d$/.test(String.fromCharCode(...b.subarray(0, 8)));
  const head1 = kind === "png" ? pngHead : kind === "jpg" ? jpgHead : kind === "webp" ? webpHead : kind === "wav" ? wavHead : kind === "mp4" ? mp4Head : pdf ? pdfHead : webmHead;
  const headBytes = kind === "mp4" ? 4096 : 64;
  const what = isPic ? "picture" : kind === "wav" ? "speech file" : pdf ? "PDF" : "video";
  const ext = kind === "png" ? /\.png$/i : kind === "jpg" ? /\.jpe?g$/i : kind === "webp" ? /\.webp$/i : kind === "wav" ? /\.wav$/i : kind === "mp4" ? /\.mp4$/i : pdf ? /\.pdf$/i : /\.webm$/i;
  const extErr = kind === "png" ? "only a picture PROMPIT laid images on (.png) is written this way"
    : kind === "jpg" ? "only a JPEG picture (.jpg or .jpeg) is written this way"
    : kind === "webp" ? "only a WebP picture (.webp) is written this way"
    : kind === "wav" ? "only a speech file (.wav) is written this way"
    : kind === "mp4" ? "only a video (.mp4) is written this way"
    : pdf ? "only a PDF (.pdf) is written this way"
    : "only a video (.webm) is written this way";
  const headErr = kind === "png" ? "the bytes are not a PNG picture, which the name says they are"
    : kind === "jpg" ? "the bytes are not a JPEG picture, which the name says they are"
    : kind === "webp" ? "the bytes are not a WebP picture, which the name says they are"
    : kind === "wav" ? "the bytes are not a WAV file, which the name says they are"
    : kind === "mp4" ? "the bytes are not an MP4 video, which the name says they are"
    : pdf ? "the bytes are not a PDF, which the name says they are"
    : "the bytes are not a WebM video, which the name says they are";
  if (!rootIsSandboxable(req.root)) return { rel, ok: false, error: "the project path contains a comma, which cannot be sandboxed" };
  if (!ext.test(rel)) return { rel, ok: false, error: extErr };
  const abs = resolveInside(req.root, rel);
  if (!abs) return { rel, ok: false, error: pathRefusalReason(req.root, rel), boundary: true };
  if (!realInside(req.root, abs)) return { rel, ok: false, error: "path resolves outside the project root (symlink?)", boundary: true };
  // The source is the job's own file: an absolute path OUTSIDE the project, a plain file and not a link.
  const src = String(req.src ?? "");
  if (!src || !(src.startsWith("/") || /^[A-Za-z]:[\\/]/.test(src))) return { rel, ok: false, error: `the ${what}'s source is not a full path` };
  if (!isOutsideProject(req.root, src, false)) {
    let exists = false;
    try { Deno.lstatSync(src); exists = true; } catch { /* absent */ }
    if (!exists) return { rel, ok: false, error: `the ${what}'s source file is not there` };
    return { rel, ok: false, error: `the ${what}'s source is inside the project; only a file PROMPIT's ${isPic ? "image" : kind === "wav" ? "speech" : "video"} job made is copied in` };
  }
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(src); } catch { return { rel, ok: false, error: `the ${what}'s source file is not there` }; }
  if (!st.isFile || st.isSymlink) return { rel, ok: false, error: `the ${what}'s source is not a plain file` };
  if (st.size <= 0 || st.size > cap) return { rel, ok: false, error: `file is ${st.size} bytes, over the ${cap} byte limit` };
  const head = readHead(src, headBytes);
  if (!head || !head1(head)) return { rel, ok: false, error: headErr };
  // The copy's own name is the server's choice when it gives one (8 hex), so the server can take a copy cut short by a
  // stop or the timeout away again: this process is killed then, and cleans up nothing.
  const token = /^[0-9a-f]{8}$/.test(String(req.part ?? "")) ? String(req.part) : crypto.randomUUID().slice(0, 8);
  const part = `${abs}.prompit-${token}.part`;
  try {
    ensureParentDir(abs);
    Deno.copyFileSync(src, part);
    // Checked again on what landed: the size, and the header, so a source changed between the look and the copy is caught.
    const got = Deno.statSync(part).size;
    const again = readHead(part, headBytes);
    if (got !== st.size || got > cap || !again || !head1(again)) {
      try { Deno.removeSync(part); } catch { /* gone */ }
      return { rel, ok: false, error: `the ${what} changed while it was being copied in, so it was not written` };
    }
    // The media plan (Wave 0.3): a PDF is checked whole, on the bytes that landed, before it takes its name.
    if (pdf) {
      const why = await pdfActiveContentRefusal(Deno.readFileSync(part));
      if (why) {
        try { Deno.removeSync(part); } catch { /* gone */ }
        return { rel, ok: false, error: `the PDF was not written: ${why}` };
      }
    }
    Deno.renameSync(part, abs);
    return { rel, ok: true, bytes: got };
  } catch (e) {
    try { Deno.removeSync(part); } catch { /* nothing copied */ }
    return { rel, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, ...(isRuntimeRefusal(e) ? { boundary: true } : {}) };
  }
}

/* ---- PNG, read and written here (v12.85: references and placing) ----
 * A picture a model names from the project (a reference for the image or video model, or an image to place on a
 * picture) is opened HERE, inside the sandbox, never by sd-cli (which runs outside it) and never by the server. The
 * `refs` request reads the project and writes only the job's own folder, so a crafted file meets a decoder that can
 * reach nothing else. Each picture is decoded under hard limits (its sides, its pixels, its file, the exact size its
 * data must inflate to) and written again as a plain PNG of PROMPIT's own: IHDR, IDAT, IEND and nothing else. sd-cli
 * only ever opens those copies. The `compose` request reads and writes the job's folder only: it lays the placed copies
 * over sd-cli's picture and writes the result, which the `media` request copies into the project as it copies a video.
 * PNG only, by the operator's choice (31 October 2026): every format accepted is one more decoder in reach. */

/** The largest picture opened: a side, the pixels, and the file. */
const PNG_MAX_SIDE = 4096;
const PNG_MAX_PIXELS = 4096 * 4096;
const PNG_MAX_FILE_BYTES = 16 * 1024 * 1024;
/** The largest picture with placed images written: PROMPIT's PLACED_MAX_FILE_BYTES (pinned by a test). */
const PLACED_MAX_BYTES = 8 * 1024 * 1024;
/** References and placed images in one request, at most (the server's caps are lower). */
const PREP_MAX_ITEMS = 8;
/** A file name the job's folder holds: the server's choice, checked again here. */
const JOB_FILE_RE = /^(ref|place|start|end|out|final)(-[0-9]{1,2})?\.png$/;

/** Straight-alpha RGBA, 8 bits a channel. */
interface Rgba { w: number; h: number; px: Uint8Array }

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The packed picture data goes to the inflater this many bytes at a time, each piece only when it asks for the next. */
const INFLATE_SLICE_BYTES = 4096;

/** Inflate zlib data to EXACTLY `want` bytes, never more: a picture whose data says it is small but inflates without end
 *  (a decompression bomb) is stopped at the first piece that goes past its size, and one that is short is refused.
 *  The packed bytes are handed over a slice at a time, pulled as the loop below takes what came out: handed over in one
 *  piece, all of it is inflated before the first count, and a 2 MB file takes 4 GB of memory before it is refused.
 *  `fed` counts the packed bytes handed over, so the suite can see that a bomb is stopped early. */
export async function inflateExact(data: Uint8Array<ArrayBuffer>, want: number, fed?: { bytes: number }): Promise<Uint8Array> {
  let at = 0;
  const packed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(c) {
      if (at >= data.length) { c.close(); return; }
      const slice = data.subarray(at, at + INFLATE_SLICE_BYTES);
      at += slice.length;
      if (fed) fed.bytes = at;
      c.enqueue(slice);
    },
  }, { highWaterMark: 0 });
  const r = packed.pipeThrough(new DecompressionStream("deflate")).getReader();
  const out = new Uint8Array(want);
  let n = 0;
  let over = false;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (n + value.length > want) { over = true; break; }
      out.set(value, n);
      n += value.length;
    }
  } catch {
    throw new Error("its picture data is damaged");
  }
  if (over) {
    try { await r.cancel(); } catch { /* already done */ }
    throw new Error("its picture data is larger than its size says");
  }
  if (n !== want) throw new Error("its picture data is shorter than its size says");
  return out;
}

/** Bytes for one pixel and one row of a pass, by the colour type and bit depth. */
function pngChannels(ct: number): number { return ct === 0 ? 1 : ct === 2 ? 3 : ct === 3 ? 1 : ct === 4 ? 2 : 4; }
function rowBytesOf(w: number, ct: number, bd: number): number { return Math.ceil((w * pngChannels(ct) * bd) / 8); }

/** Adam7's seven passes: start x, start y, step x, step y. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

/** The undoing of the five PNG filters, row by row, in place over `rows` (filter bytes removed). */
function unfilterRows(raw: Uint8Array, at: number, height: number, rowBytes: number, bpp: number): { rows: Uint8Array; at: number } {
  const rows = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const f = raw[at++];
    const o = y * rowBytes, p = o - rowBytes;
    rows.set(raw.subarray(at, at + rowBytes), o);
    at += rowBytes;
    if (f === 0) continue;
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? rows[o + i - bpp] : 0;
      const b = y > 0 ? rows[p + i] : 0;
      const c = y > 0 && i >= bpp ? rows[p + i - bpp] : 0;
      let add: number;
      if (f === 1) add = a;
      else if (f === 2) add = b;
      else if (f === 3) add = (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else throw new Error(`a row uses filter ${f}, which PNG does not have`);
      rows[o + i] = (rows[o + i] + add) & 0xff;
    }
  }
  return { rows, at };
}

/** One picture, decoded: PNG of every colour type and bit depth, with or without interlacing, its transparency kept.
 *  Every length is checked before it is used, every chunk's checksum is checked, a critical chunk PNG does not know is
 *  refused (an ancillary one is passed over), and the picture's data must inflate to exactly the size its header says. */
async function decodePng(b: Uint8Array): Promise<Rgba> {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  if (b.length < 8 || SIG.some((v, i) => b[i] !== v)) throw new Error("it is not a PNG");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let pos = 8;
  let w = 0, h = 0, bd = 0, ct = -1, interlace = 0;
  let palette: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0, ended = false, seen = 0;
  while (!ended) {
    if (pos + 12 > b.length) throw new Error("it ends before its IEND chunk");
    if (++seen > 100_000) throw new Error("it has too many chunks");
    const len = dv.getUint32(pos);
    if (len > b.length - pos - 12) throw new Error("a chunk runs past the end of the file");
    const name = b.subarray(pos + 4, pos + 8);
    const type = String.fromCharCode(name[0], name[1], name[2], name[3]);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error("a chunk has no proper name");
    const data = b.subarray(pos + 8, pos + 8 + len);
    if (crc32([name, data]) !== dv.getUint32(pos + 8 + len)) throw new Error(`its ${type} chunk is damaged (its checksum does not match)`);
    pos += 12 + len;
    if (ct < 0 && type !== "IHDR") throw new Error("it does not begin with IHDR");
    if (type === "IHDR") {
      if (ct >= 0 || len !== 13) throw new Error("its IHDR is not a proper one");
      const d = new DataView(data.buffer, data.byteOffset, 13);
      w = d.getUint32(0); h = d.getUint32(4); bd = data[8]; ct = data[9]; interlace = data[12];
      if (data[10] !== 0 || data[11] !== 0 || interlace > 1) throw new Error("it uses a compression, filter or interlace method PNG does not have");
      const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[ct] || !depths[ct].includes(bd)) throw new Error(`colour type ${ct} at ${bd} bits is not a PNG combination`);
      if (!w || !h) throw new Error("it has no pixels");
      if (w > PNG_MAX_SIDE || h > PNG_MAX_SIDE || w * h > PNG_MAX_PIXELS) throw new Error(`it is ${w}x${h}; a picture may be ${PNG_MAX_SIDE} pixels a side at most`);
    } else if (type === "PLTE") {
      if (len === 0 || len % 3 !== 0 || len / 3 > 256 || idat.length) throw new Error("its palette is not a proper one");
      palette = data;
    } else if (type === "tRNS") {
      if (idat.length) throw new Error("its transparency comes after its picture data");
      trns = data;
    } else if (type === "IDAT") {
      idat.push(data);
      idatLen += len;
    } else if (type === "IEND") {
      ended = true;
    } else if ((name[0] & 0x20) === 0) {
      throw new Error(`it has a ${type} chunk PROMPIT does not know, which PNG says must not be passed over`);
    }
  }
  if (!idat.length) throw new Error("it has no picture data");
  if (ct === 3 && !palette) throw new Error("it has a palette colour type and no palette");
  if (ct === 3 && palette && (1 << bd) < palette.length / 3 && bd < 8) throw new Error("its palette is larger than its bit depth allows");
  if (trns && ((ct === 0 && trns.length !== 2) || (ct === 2 && trns.length !== 6) || (ct === 3 && palette && trns.length > palette.length / 3) || ct === 4 || ct === 6)) {
    throw new Error("its transparency chunk does not fit its colour type");
  }
  const z = new Uint8Array(idatLen);
  { let o = 0; for (const c of idat) { z.set(c, o); o += c.length; } }
  const ch = pngChannels(ct);
  const bpp = Math.max(1, (ch * bd) >> 3);
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  const sizes = passes.map(([x0, y0, dx, dy]) => {
    const pw = w > x0 ? Math.ceil((w - x0) / dx) : 0, ph = h > y0 ? Math.ceil((h - y0) / dy) : 0;
    return { pw, ph };
  });
  const want = sizes.reduce((s, { pw, ph }) => s + (pw && ph ? ph * (1 + rowBytesOf(pw, ct, bd)) : 0), 0);
  const raw = await inflateExact(z, want);
  const px = new Uint8Array(w * h * 4);
  const max = (1 << bd) - 1;
  const t16 = (i: number) => trns ? (trns[i] << 8) | trns[i + 1] : -1;
  let at = 0;
  passes.forEach(([x0, y0, dx, dy], k) => {
    const { pw, ph } = sizes[k];
    if (!pw || !ph) return;
    const rb = rowBytesOf(pw, ct, bd);
    const un = unfilterRows(raw, at, ph, rb, bpp);
    at = un.at;
    const rows = un.rows;
    const sample = (o: number, x: number, c: number): number => {
      if (bd === 8) return rows[o + x * ch + c];
      if (bd === 16) { const i = o + (x * ch + c) * 2; return (rows[i] << 8) | rows[i + 1]; }
      const bit = (x * ch + c) * bd;
      return (rows[o + (bit >> 3)] >> (8 - bd - (bit & 7))) & max;
    };
    const to8 = (v: number) => bd === 16 ? v >> 8 : bd === 8 ? v : Math.round((v * 255) / max);
    for (let y = 0; y < ph; y++) {
      const o = y * rb;
      for (let x = 0; x < pw; x++) {
        const d = (((y0 + y * dy) * w) + x0 + x * dx) * 4;
        let r: number, g: number, bl: number, a = 255;
        if (ct === 0) {
          const v = sample(o, x, 0);
          r = g = bl = to8(v);
          if (trns && v === t16(0)) a = 0;
        } else if (ct === 2) {
          const vr = sample(o, x, 0), vg = sample(o, x, 1), vb = sample(o, x, 2);
          r = to8(vr); g = to8(vg); bl = to8(vb);
          if (trns && vr === t16(0) && vg === t16(2) && vb === t16(4)) a = 0;
        } else if (ct === 3) {
          const i = sample(o, x, 0);
          if (!palette || i * 3 + 2 >= palette.length) throw new Error("a pixel names a palette colour that is not there");
          r = palette[i * 3]; g = palette[i * 3 + 1]; bl = palette[i * 3 + 2];
          if (trns && i < trns.length) a = trns[i];
        } else if (ct === 4) {
          r = g = bl = to8(sample(o, x, 0));
          a = to8(sample(o, x, 1));
        } else {
          r = to8(sample(o, x, 0)); g = to8(sample(o, x, 1)); bl = to8(sample(o, x, 2));
          a = to8(sample(o, x, 3));
        }
        px[d] = r; px[d + 1] = g; px[d + 2] = bl; px[d + 3] = a;
      }
    }
  });
  return { w, h, px };
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  const name = new TextEncoder().encode(type);
  out.set(name, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32([name, data]));
  return out;
}

/** A plain PNG of PROMPIT's own: RGB when every pixel is opaque, RGBA otherwise, 8 bits, no interlacing, each row's
 *  filter chosen by the usual smallest-sum rule (or `fixed`, one filter for every row, where the size does not matter),
 *  and no chunk but IHDR, IDAT and IEND. */
async function encodePng(img: Rgba, fixed?: number): Promise<Uint8Array> {
  let opaque = true;
  for (let i = 3; i < img.px.length; i += 4) if (img.px[i] !== 255) { opaque = false; break; }
  const ch = opaque ? 3 : 4;
  const rb = img.w * ch;
  const raw = new Uint8Array(img.h * (rb + 1));
  let cur = new Uint8Array(rb), prev = new Uint8Array(rb);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(rb));
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const s = (y * img.w + x) * 4, d = x * ch;
      cur[d] = img.px[s]; cur[d + 1] = img.px[s + 1]; cur[d + 2] = img.px[s + 2];
      if (ch === 4) cur[d + 3] = img.px[s + 3];
    }
    let best = 0, bestScore = Infinity;
    for (let f = fixed ?? 0; f < (fixed === undefined ? 5 : fixed + 1); f++) {
      const out = cand[f];
      let score = 0;
      for (let i = 0; i < rb; i++) {
        const a = i >= ch ? cur[i - ch] : 0, b = y > 0 ? prev[i] : 0, c = y > 0 && i >= ch ? prev[i - ch] : 0;
        let p: number;
        if (f === 0) p = 0;
        else if (f === 1) p = a;
        else if (f === 2) p = b;
        else if (f === 3) p = (a + b) >> 1;
        else { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        const v = (cur[i] - p) & 0xff;
        out[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) { bestScore = score; best = f; }
    }
    const o = y * (rb + 1);
    raw[o] = best;
    raw.set(cand[best], o + 1);
    const t = prev; prev = cur; cur = t;
  }
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, img.w); dv.setUint32(4, img.h);
  ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", ihdr), pngChunk("IDAT", z), pngChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** For each destination coordinate, the source coordinates it draws from and their weights: a tent filter, as wide as
 *  the scale when shrinking (every source pixel counted) and one pixel when enlarging (bilinear). */
function tentWeights(src: number, dst: number): { at: Int32Array; w: Float32Array; n: Int32Array; k: number } {
  const scale = src / dst;
  const support = Math.max(1, scale);
  const k = Math.ceil(support) * 2 + 1;
  const at = new Int32Array(dst * k), w = new Float32Array(dst * k), n = new Int32Array(dst);
  for (let d = 0; d < dst; d++) {
    const center = (d + 0.5) * scale - 0.5;
    const lo = Math.ceil(center - support), hi = Math.floor(center + support);
    let sum = 0, m = 0;
    for (let i = lo; i <= hi && m < k; i++) {
      const wt = Math.max(0, 1 - Math.abs(i - center) / support);
      if (wt <= 0) continue;
      at[d * k + m] = Math.min(src - 1, Math.max(0, i));
      w[d * k + m] = wt;
      sum += wt;
      m++;
    }
    if (m === 0) { at[d * k] = Math.min(src - 1, Math.max(0, Math.round(center))); w[d * k] = 1; m = 1; sum = 1; }
    for (let j = 0; j < m; j++) w[d * k + j] /= sum;
    n[d] = m;
  }
  return { at, w, n, k };
}

/** The picture at `dw` x `dh`, resampled in premultiplied alpha so a transparent edge does not bleed dark. A picture
 *  already that size comes back as it is: placed at its own size, every pixel is the operator's own. */
function resize(img: Rgba, dw: number, dh: number): Rgba {
  if (dw === img.w && dh === img.h) return img;
  const hx = tentWeights(img.w, dw), vy = tentWeights(img.h, dh);
  const tmp = new Float32Array(dw * img.h * 4);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < hx.n[x]; j++) {
        const s = (y * img.w + hx.at[x * hx.k + j]) * 4, wt = hx.w[x * hx.k + j];
        const al = img.px[s + 3] / 255;
        r += img.px[s] * al * wt; g += img.px[s + 1] * al * wt; b += img.px[s + 2] * al * wt; a += img.px[s + 3] * wt;
      }
      const d = (y * dw + x) * 4;
      tmp[d] = r; tmp[d + 1] = g; tmp[d + 2] = b; tmp[d + 3] = a;
    }
  }
  const px = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < vy.n[y]; j++) {
        const s = (vy.at[y * vy.k + j] * dw + x) * 4, wt = vy.w[y * vy.k + j];
        r += tmp[s] * wt; g += tmp[s + 1] * wt; b += tmp[s + 2] * wt; a += tmp[s + 3] * wt;
      }
      const d = (y * dw + x) * 4;
      const al = a / 255;
      px[d + 3] = Math.max(0, Math.min(255, Math.round(a)));
      if (al > 0) {
        px[d] = Math.max(0, Math.min(255, Math.round(r / al)));
        px[d + 1] = Math.max(0, Math.min(255, Math.round(g / al)));
        px[d + 2] = Math.max(0, Math.min(255, Math.round(b / al)));
      }
    }
  }
  return { w: dw, h: dh, px };
}

/** Where a placed image may stand on the picture: its anchor. */
const PLACE_ANCHORS = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];

/** The placed image's size and corner on a `W` x `H` picture, PURE. `width` is a share of the picture's width (1 to
 *  100), or null for the image's own size. Either way it is shrunk, keeping its shape, to fit inside the picture less a
 *  margin of 4% of the picture's shorter side on every edge, and never enlarged past that. The margin also sets it off
 *  the edge it is anchored to; at the centre it is centred. */
function placeBox(W: number, H: number, iw: number, ih: number, anchor: string, width: number | null): { x: number; y: number; w: number; h: number } {
  const m = Math.round(Math.min(W, H) * 0.04);
  let w = width === null ? iw : Math.max(1, Math.round((W * width) / 100));
  let h = Math.max(1, Math.round((w * ih) / iw));
  const fit = Math.min(1, (W - 2 * m) / w, (H - 2 * m) / h);
  if (fit < 1) { w = Math.max(1, Math.floor(w * fit)); h = Math.max(1, Math.floor(h * fit)); }
  const col = anchor.endsWith("left") ? "l" : anchor.endsWith("right") ? "r" : "c";
  const row = anchor.startsWith("top") ? "t" : anchor.startsWith("bottom") ? "b" : "c";
  const x = col === "l" ? m : col === "r" ? W - w - m : Math.round((W - w) / 2);
  const y = row === "t" ? m : row === "b" ? H - h - m : Math.round((H - h) / 2);
  return { x, y, w, h };
}

/** `top` laid over `base` at x, y: straight alpha, "over". */
function overlay(base: Rgba, top: Rgba, x: number, y: number): void {
  for (let j = 0; j < top.h; j++) {
    const by = y + j;
    if (by < 0 || by >= base.h) continue;
    for (let i = 0; i < top.w; i++) {
      const bx = x + i;
      if (bx < 0 || bx >= base.w) continue;
      const s = (j * top.w + i) * 4, d = (by * base.w + bx) * 4;
      const a = top.px[s + 3] / 255;
      if (a <= 0) continue;
      const ba = base.px[d + 3] / 255;
      const oa = a + ba * (1 - a);
      for (let c = 0; c < 3; c++) {
        const v = (top.px[s + c] * a + base.px[d + c] * ba * (1 - a)) / (oa || 1);
        base.px[d + c] = Math.max(0, Math.min(255, Math.round(v)));
      }
      base.px[d + 3] = Math.max(0, Math.min(255, Math.round(oa * 255)));
    }
  }
}

/** A full local path, as the server gives the job's folder. */
function isFullPath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/** A plain file's bytes under `cap`, never through a link. */
function plainFileBytes(abs: string, cap: number): Uint8Array {
  const st = Deno.lstatSync(abs);
  if (!st.isFile || st.isSymlink) throw new Error("it is not a plain file");
  if (st.size <= 0) throw new Error("it is empty");
  if (st.size > cap) throw new Error(`it is ${st.size} bytes; a picture may be ${cap} bytes at most`);
  if (typeof st.nlink === "number" && st.nlink > 1) throw new Error("it is a hard link");
  return Deno.readFileSync(abs);
}

type RefItem = { rel: string; out: string };
type RefResult = { rel: string; ok: boolean; w?: number; h?: number; error?: string; boundary?: boolean };

/** `refs`: each picture the model named, read from the project, decoded and written again into the job's folder. */
async function doRefs(req: { root: string; dir: string; items: RefItem[] }): Promise<{ results: RefResult[] }> {
  const items = Array.isArray(req.items) ? req.items : [];
  const results: RefResult[] = [];
  const root = String(req.root ?? ""), dir = String(req.dir ?? "");
  const all = (error: string) => ({ results: items.map((it) => ({ rel: String(it?.rel ?? ""), ok: false, error })) });
  if (!rootIsSandboxable(root) || !rootIsSandboxable(dir)) return all("a path contains a comma, which cannot be sandboxed");
  if (!isFullPath(dir)) return all("the job's folder is not a full path");
  if (!isOutsideProject(root, dir, true)) return all("the job's folder is inside the project; the copies are written only outside it");
  if (items.length > PREP_MAX_ITEMS) return all(`at most ${PREP_MAX_ITEMS} pictures a request`);
  for (const it of items) {
    const rel = String(it?.rel ?? ""), out = String(it?.out ?? "");
    if (!JOB_FILE_RE.test(out)) { results.push({ rel, ok: false, error: "the copy's name is not one PROMPIT gives" }); continue; }
    if (!/\.png$/i.test(rel)) { results.push({ rel, ok: false, error: "only a PNG picture is taken" }); continue; }
    const normRel = rel.replace(/\\/g, "/");
    if (REF_SENSITIVE_RE.test(normRel) || normRel.split("/").some((s) => s.toLowerCase() === ".prompit_trash")) {
      results.push({ rel, ok: false, error: `${rel} may not be read`, boundary: true });
      continue;
    }
    const abs = resolveInside(root, rel);
    if (!abs) {
      // A folder other tools run files from (.git, .github, …) is refused by the same rule a write is, in a read's words
      // and not charged as an escape (review, 31 October 2026); every other refusal is one.
      const seg = rel.replace(/\\/g, "/").split("/").find((p) => NO_WRITE_DIRS.has(p.toLowerCase()));
      results.push(seg
        ? { rel, ok: false, error: `${rel} is inside ${seg}/, a folder other tools run files from; PROMPIT takes no picture from there` }
        : { rel, ok: false, error: pathRefusalReason(root, rel), boundary: true });
      continue;
    }
    if (!realInside(root, abs)) { results.push({ rel, ok: false, error: "path resolves outside the project root (symlink?)", boundary: true }); continue; }
    try {
      const img = await decodePng(plainFileBytes(abs, PNG_MAX_FILE_BYTES));
      // The copy stays in the job's folder, so its size does not matter: one filter for every row, not the search.
      const clean = await encodePng(img, 4);
      Deno.writeFileSync(joinPath(dir, out), clean, { createNew: true });
      results.push({ rel, ok: true, w: img.w, h: img.h });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ rel, ok: false, error: isRuntimeRefusal(e) ? `${rel} could not be read inside the sandbox` : `${rel}: ${msg}`, ...(isRuntimeRefusal(e) ? { boundary: true } : {}) });
    }
  }
  return { results };
}

type PlaceItem = { file: string; anchor: string; width: number | null };

/** `compose`: the placed copies laid over sd-cli's picture, the result written into the job's folder. */
async function doCompose(req: { dir: string; base: string; out: string; places: PlaceItem[] }): Promise<{ ok: boolean; w?: number; h?: number; bytes?: number; error?: string }> {
  const dir = String(req.dir ?? ""), base = String(req.base ?? ""), out = String(req.out ?? "");
  const places = Array.isArray(req.places) ? req.places : [];
  if (!isFullPath(dir) || !rootIsSandboxable(dir)) return { ok: false, error: "the job's folder is not a full path PROMPIT can sandbox" };
  if (!JOB_FILE_RE.test(base) || !JOB_FILE_RE.test(out) || base === out) return { ok: false, error: "a file name is not one PROMPIT gives" };
  if (!places.length || places.length > PREP_MAX_ITEMS) return { ok: false, error: `between 1 and ${PREP_MAX_ITEMS} images may be placed` };
  try {
    const pic = await decodePng(plainFileBytes(joinPath(dir, base), 2 * PNG_MAX_FILE_BYTES));
    for (const p of places) {
      const file = String(p?.file ?? ""), anchor = String(p?.anchor ?? "");
      const width = p?.width === null || p?.width === undefined ? null : Number(p.width);
      if (!JOB_FILE_RE.test(file)) return { ok: false, error: "a placed image's name is not one PROMPIT gives" };
      if (!PLACE_ANCHORS.includes(anchor)) return { ok: false, error: `${anchor} is not a place an image may stand` };
      if (width !== null && !(Number.isInteger(width) && width >= 1 && width <= 100)) return { ok: false, error: "a placed image's width is a share of the picture, 1 to 100" };
      const img = await decodePng(plainFileBytes(joinPath(dir, file), PNG_MAX_FILE_BYTES));
      const box = placeBox(pic.w, pic.h, img.w, img.h, anchor, width);
      overlay(pic, resize(img, box.w, box.h), box.x, box.y);
    }
    const bytes = await encodePng(pic);
    if (bytes.length > PLACED_MAX_BYTES) return { ok: false, error: `the picture with its placed images is ${(bytes.length / 1048576).toFixed(1)} MB as a PNG, over the ${PLACED_MAX_BYTES / 1048576} MB it may be; ask for a smaller size` };
    Deno.writeFileSync(joinPath(dir, out), bytes, { createNew: true });
    return { ok: true, w: pic.w, h: pic.h, bytes: bytes.length };
  } catch (e) {
    return { ok: false, error: isRuntimeRefusal(e) ? "the job's folder could not be used inside the sandbox" : (e instanceof Error ? e.message : String(e)) };
  }
}

// v12.75 (review F18): the `run` request is gone. It only vetted a script's path and answered whether the file existed;
// nothing has sent it since scripts ran through sandboxRun, and a request nobody sends is a door nobody watches.

async function main(): Promise<void> {
  const raw = await new Response(Deno.stdin.readable).text();
  let req: Req;
  try {
    req = JSON.parse(raw);
  } catch {
    console.log(JSON.stringify({ error: "bad request" }));
    return;
  }
  try {
    if (req.op === "write") console.log(JSON.stringify(doWrite(req)));
    else if (req.op === "fileop") console.log(JSON.stringify(doFileOp(req)));
    else if (req.op === "media") console.log(JSON.stringify({ results: [await doMedia(req)] }));
    // v12.85 (references and placing).
    else if (req.op === "refs") console.log(JSON.stringify(await doRefs(req)));
    else if (req.op === "compose") console.log(JSON.stringify(await doCompose(req)));
    else console.log(JSON.stringify({ error: "unknown op" }));
  } catch (e) {
    console.log(JSON.stringify({ error: `${(e as Error).name}: ${(e as Error).message}` }));
  }
}

if (import.meta.main) await main();
