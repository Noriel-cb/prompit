// prompit_core.ts
// Leaf helpers with no state: paths, filesystem predicates, hashing, globs.
//
// Moved out of prompit_server.ts byte-for-byte (v11.51). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

// --- Tiny path helpers ------------------------------------------------------
export const IS_WIN = Deno.build.os === "windows";

export const SEP = IS_WIN ? "\\" : "/";

export function joinPath(a: string, b: string): string {
  if (a.endsWith("/") || a.endsWith("\\")) return a + b;
  return a + SEP + b;
}

export function baseName(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** v12.126: a program's name as a rule compares it: no folder, no `.exe`, lower case, so `C:\pro-strata\strata-poly.exe`
 *  and `/opt/s/strata-poly` are both `strata-poly`. Pure. */
export function programName(p: string): string {
  return String(p).replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
}

export function parentDir(p: string): string | null {
  const norm = p.replace(/[\\/]+$/, "");
  if (norm === "") return null;
  if (IS_WIN && /^[A-Za-z]:$/.test(norm)) return ""; // drive root -> drive list
  const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  if (idx < 0) return IS_WIN ? "" : "/";
  if (IS_WIN && idx === 2 && /^[A-Za-z]:$/.test(norm.slice(0, 2))) return norm.slice(0, 3);
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

/** True for `C:\x`, `C:/x`, `\\server\share`, and POSIX `/x`. */
export function isAbsolutePath(p: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(p)) return true;
  if (/^[\\/]{2}[^\\/]/.test(p)) return true; // UNC
  return p.startsWith("/");
}

/** True for `C:\`, `C:/`, `/` — a whole filesystem root. */
export function isFilesystemRoot(p: string): boolean {
  const t = String(p ?? "").trim();
  if (/^[A-Za-z]:[\\/]*$/.test(t)) return true;
  if (/^[\\/]+$/.test(t)) return true;
  return false;
}

/**
 * Collapse `.` and `..` and normalise separators for containment comparison.
 * Case-folds on Windows only — on Linux `/tmp/a` and `/tmp/A` are different
 * directories and must not compare equal.
 */
export function normAbs(s: string): string {
  const x = String(s ?? "").replace(/\\/g, "/");
  const isRooted = x.startsWith("/");
  const parts: string[] = [];
  for (const seg of x.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.length) parts.pop(); continue; }
    parts.push(seg);
  }
  let out = parts.join("/");
  if (isRooted) out = "/" + out;
  if (out.length > 1) out = out.replace(/\/+$/, "");
  return IS_WIN ? out.toLowerCase() : out;
}

// --- Filesystem predicates --------------------------------------------------
export function statSafe(p: string): Deno.FileInfo | null { try { return Deno.statSync(p); } catch { return null; } }

/** lstat does NOT follow links, so it still sees a symlink whose target is absent. */
export function lstatSafe(p: string): Deno.FileInfo | null { try { return Deno.lstatSync(p); } catch { return null; } }

/** v12.39: does a stored wait-until time still hold? "wait" while `until` is ahead of `now` by no more than `longest`, the
 *  most the code that set it ever waits; "over" once it has passed; "clock-back" when it lies further ahead than `longest`
 *  allows, which only happens when the clock moved BACK after the wait was set. A VM that boots hours fast and is then
 *  corrected did that (5 October 2026): a Discord retry set "8 minutes from now" by the fast clock held for 14 hours. The
 *  caller ends such a wait now and says so. */
export function waitHolds(until: number, now: number, longest: number): "wait" | "over" | "clock-back" {
  if (!(until > now)) return "over";
  return until - now > longest ? "clock-back" : "wait";
}

/** v12.39: a time stamped while the clock ran ahead lies in the future. A guard measured from it ("since the run ended",
 *  "since the Prop wrote this") would hold until the clock caught up; taken as "now" when it is noticed, the guard keeps
 *  its own window instead. The caller stores the result back. */
export function notInFuture(t: number, now: number): number { return Math.min(t, now); }

const DAY_STAMP_RE = /^\d{4}-\d{2}-\d{2}$/;
/** v12.39: does a count stamped with local day `stored` ("YYYY-MM-DD") still count on `today`? The same day does. So does a
 *  day LATER than today, which only a clock that moved back after the stamp can leave: what was counted then is today's, so a
 *  daily limit is never started again by a clock change. The caller relabels the stamp as today. An earlier day, an empty
 *  stamp or a malformed one starts a new day, as before. */
export function keepsDay(stored: string, today: string): boolean {
  return stored === today || (DAY_STAMP_RE.test(stored) && DAY_STAMP_RE.test(today) && stored > today);
}

export function isDir(p: string): boolean { const s = statSafe(p); return !!s && s.isDirectory; }

export function isFile(p: string): boolean { const s = statSafe(p); return !!s && s.isFile; }

export function exists(p: string): boolean { return statSafe(p) !== null; }

/** How the file at `abs` ends (v12.59): "newline", "none", or null when it is
 *  absent, not a file or unreadable. Reads its last byte and nothing else. */
export function fileEnding(abs: string): "newline" | "none" | null {
  const st = statSafe(abs);
  if (!st || !st.isFile) return null;
  if (st.size === 0) return "none";
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(abs, { read: true });
    f.seekSync(st.size - 1, Deno.SeekMode.Start);
    const b = new Uint8Array(1);
    return f.readSync(b) === 1 ? (b[0] === 10 ? "newline" : "none") : null;
  } catch { return null; } finally { try { f?.close(); } catch { /* already closed */ } }
}

/**
 * The bytes a whole-file write should land (v12.59). A `file:` block's content
 * is the lines between its fences, so it never ends in a newline, and every
 * whole-file write used to strip the file's last one: a file written back
 * unchanged read as changed (the round 3 bench failed a correct deno std fix on
 * exactly that), and every rewrite showed up in a diff. The file decides: one
 * that ends in a newline keeps it, one that does not stays without, and a new
 * file gets one. Content that already ends in a newline is left alone.
 */
export function withFinalNewline(content: string, ending: "newline" | "none" | null): string {
  if (!content || content.endsWith("\n") || ending === "none") return content;
  return content + (content.includes("\r\n") ? "\r\n" : "\n");
}

export function ensureParentDir(abs: string): void {
  const cut = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
  const dir = cut > 0 ? abs.slice(0, cut) : "";
  if (dir && !exists(dir)) Deno.mkdirSync(dir, { recursive: true });
}

/** Read a text file, refusing anything over the cap instead of blocking. */
/**
 * Write a file so a reader never sees a half-written one.
 *
 * Write to a uniquely-named temp beside the target, then rename over it: the
 * rename is atomic, so a crash or a concurrent reader gets either the old file
 * or the new one and never a truncated JSON document. The unique suffix
 * matters as much as the rename — a fixed ".tmp" meant two concurrent saves
 * could rename each other's half-written file into place.
 *
 * Throws on failure, having cleaned up its temp. Callers decide what a failed
 * write means: for a transcript it is logged and swallowed, for a session
 * archive it is logged and reported as "not archived".
 */
export function writeFileAtomic(target: string, text: string): void {
  const tmp = target + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
  try {
    Deno.writeTextFileSync(tmp, text);
    // v12.75 (review g1 S19 follow-up): the file put in place keeps the permission bits of the one it replaces (never the
    // setuid, setgid or sticky bits), as a plain write kept them. The editor's save is written this way now, and a script
    // saved in it would otherwise lose its exec bit. Windows has no such bits.
    if (!IS_WIN) {
      let mode: number | null = null;
      try { mode = Deno.statSync(target).mode; } catch { /* a new file: the default mode */ }
      if (mode !== null) Deno.chmodSync(tmp, mode & 0o777);
    }
    Deno.renameSync(tmp, target);
  } catch (e) {
    try { Deno.removeSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

export function readTextCapped(p: string, cap = MAX_TEXT_READ_BYTES): string {
  const st = statSafe(p);
  if (!st) throw new Error("file not found");
  if (st.size > cap) throw new Error(`file is too large to read (${st.size} bytes, cap ${cap})`);
  return Deno.readTextFileSync(p);
}

/**
 * A small, deliberately boring glob. `**` crosses folder separators, `*` and
 * `?` do not, and a pattern with no `/` in it is matched against the file's
 * NAME anywhere in the tree (the behaviour people expect from `*.lock`).
 * Everything else is literal — no character classes, no braces, no negation.
 */
export function globToRegExp(pat: string): RegExp {
  const p = pat.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "/**");
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      // v12.75 (review F4): `**/` is any folder or none, `(?:.*/)?`. It was `.*`, so `**/key.pem` also matched
      // `monkey.pem`: a canary or a deny tripped on a neighbour's name, and `allow-write: **/build.sh` lifted the
      // persistence refusal for `rebuild.sh`. A `**` with no slash after it is still everything below.
      if (p[i + 1] === "*") { i++; if (p[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*"; }
      else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, IS_WIN ? "i" : "");
}

export function globMatch(pat: string, rel: string): boolean {
  // Normalised the SAME way the resolver normalises before writing. The
  // resolver drops "." segments, so `./dist/app.js` lands in `dist/` — and a
  // rule of `dist/**` used to miss it entirely, because only the PATTERN had
  // its leading "./" stripped. Redundant separators go the same way.
  // And the `res://` scheme the resolver strips (v12.64): `res://private/x` was written to `private/x` while every
  // folder fence (deny-write, deny-read, canary) was asked about `res:/private/x` and said no.
  const clean = String(rel)
    .replace(/^\s*res:\/\//i, "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".")
    .join("/");
  const re = globToRegExp(pat);
  if (re.test(clean)) return true;
  // A bare name pattern matches at any depth.
  if (!pat.includes("/")) {
    const base = clean.split("/").pop() ?? clean;
    if (re.test(base)) return true;
  }
  return false;
}

/** v12.75 (review F7): could `pat` match anything BELOW the folder `relDir`, by `globMatch`'s rules? Pure, and
 *  generous wherever it cannot be sure (a bare name, a `**` anywhere): the caller walks a folder that answers yes. */
export function globCouldMatchUnder(pat: string, relDir: string): boolean {
  if (!pat.includes("/")) return true;   // a bare name matches at any depth
  const p = pat.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "/**");
  const segs = p.split("/");
  const dir = relDir.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  for (let i = 0; i < dir.length; i++) {
    if (i >= segs.length) return false;
    if (segs[i].includes("**")) return true;
    const one = segs[i].replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
    if (!new RegExp("^" + one + "$", IS_WIN ? "i" : "").test(dir[i])) return false;
  }
  return segs.length > dir.length;
}

export function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Whole-file read caps. Reads are synchronous, so an unbounded read blocks the
 *  event loop and can exhaust memory. */
export const MAX_TEXT_READ_BYTES = 5_000_000;

/* ------------------------- tamper-evident records ---------------------------
 *
 * Two files are hash-chained (v11.13): the per-project audit.log and the
 * global alerts.jsonl. Each line carries the SHA-256 of the line before it,
 * so a line deleted, altered or inserted after the fact breaks the chain at
 * a point `verify` can name. That is the achievable form of "cannot be
 * tampered with" on a machine the tamperer may own: EVIDENCE, not prevention.
 * Prevention of the model touching either file is the existing fact that
 * both live beside the server, outside every project root, unreachable from
 * the sandbox.
 *
 * Who the chain is for: not the model (it cannot reach the file) and not a
 * root-level compromise of this account (which can rewrite every line and
 * re-chain them — no local structure survives that). It is for the middle
 * case: a partial tamper, a truncation, a "helpful" edit, a crashed writer.
 * And for the courier: every alert carries the project's current audit head,
 * so a Gotify history on another host holds anchors a local rewrite cannot
 * reach. That is what makes the chain worth more than a checksum.
 *
 * Synchronous SHA-256, in-house. loopAudit is called from ~90 sites as a
 * fire-and-forget statement, and WebCrypto is async only: an awaited hash
 * would reorder lines under concurrency, and a promise-then would let two
 * writers race for the same `prev`. Sixty lines of FIPS 180-4 beat either,
 * and the test checks every output against crypto.subtle.
 */
export const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  return sha256HexBytes(new TextEncoder().encode(input));
}

export function sha256HexBytes(msg: Uint8Array): string {
  const padLen = ((msg.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const dv = new DataView(buf.buffer);
  // Bit length, big-endian, as two 32-bit words: high = len / 2^29, low = len * 8.
  dv.setUint32(padLen - 8, Math.floor(msg.length / 0x20000000), false);
  dv.setUint32(padLen - 4, (msg.length << 3) >>> 0, false);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return [...H].map((x) => x.toString(16).padStart(8, "0")).join("");
}
