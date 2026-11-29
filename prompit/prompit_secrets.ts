// prompit_secrets.ts
// Secrets: the two key variables are read only to strip and redact them. Exact-value redaction, plus the base64 and hex forms of values PROMPIT actually holds.
//
// Moved out of prompit_server.ts byte-for-byte (v11.52). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

// --- Secrets ----------------------------------------------------------------
/**
 * Probe the env permission WITHOUT triggering Deno's interactive prompt.
 *
 * This is the fix for the v3 startup hang: `Deno.env.get` on a not-yet-granted
 * permission blocks on a console prompt whenever stdin is a TTY, which is every
 * real Windows launch. `permissions.querySync` never prompts.
 */
export function envGranted(name: string): boolean {
  try {
    return Deno.permissions.querySync({ name: "env", variable: name }).state === "granted";
  } catch {
    return false;
  }
}

/** Audit S2: where each Windows system program PROMPIT starts lives under %SystemRoot%. Every start of one goes through
 *  windowsTool with an entry of this table (or windowsProgram, for DEPLOY's runner), and a test holds each entry to the
 *  program's real place. fsutil, whoami and tar build the same full path where they are started. */
export const WINDOWS_PROGRAMS = {
  cmd: "System32\\cmd.exe",
  explorer: "explorer.exe",
  icacls: "System32\\icacls.exe",
  net: "System32\\net.exe",
  netstat: "System32\\netstat.exe",
  notepad: "System32\\notepad.exe",
  powershell: "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  rundll32: "System32\\rundll32.exe",
  schtasks: "System32\\schtasks.exe",
  where: "System32\\where.exe",
} as const;

/** Audit S2: a Windows system program by its full path under %SystemRoot% (`rel`, an entry of WINDOWS_PROGRAMS), as fsutil
 *  and tar already are, so no folder searched before System32 (the application's own, or one early on PATH) can supply a
 *  program of that name. Where SystemRoot cannot be read (not granted, unset, or not a full path), C:\\Windows, as fsutil
 *  and tar do: never a search. */
export function windowsTool(rel: string, root: string | null = envGranted("SystemRoot") ? Deno.env.get("SystemRoot") ?? null : null): string {
  return windowsRoot(root) + "\\" + rel;
}

/** The folder windowsTool starts from: %SystemRoot% when it is a full path, else C:\\Windows; no trailing separator. */
function windowsRoot(root: string | null): string {
  const base = root && /^(?:[A-Za-z]:|\\\\)/.test(root) ? root : "C:\\Windows";
  return base.replace(/[\\/]+$/, "");
}

/** Weekly scan 29 Nov 2026: where NVIDIA's driver puts nvidia-smi.exe on Windows. Current (DCH) drivers: System32, under
 *  %SystemRoot%. Older ones: Program Files\\NVIDIA Corporation\\NVSMI, on the drive %SystemRoot% is on. */
export const NVIDIA_SMI_WINDOWS = {
  system32: "System32\\nvidia-smi.exe",
  nvsmi: "Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
} as const;

/** Weekly scan 29 Nov 2026 (the S2 class): what PROMPIT starts to ask nvidia-smi. On Windows a full path, never a search
 *  of PATH or of deno.exe's own folder: System32's copy when it is a file, else the older NVSMI folder's when that is, else
 *  System32's (which then fails to start, as a machine without the tool always has). Off Windows the name, as before. */
export function nvidiaSmiProgram(
  isWin: boolean = Deno.build.os === "windows",
  isFileAt: (path: string) => boolean = fileAt,
  root: string | null = isWin && envGranted("SystemRoot") ? Deno.env.get("SystemRoot") ?? null : null,
): string {
  if (!isWin) return "nvidia-smi";
  const base = windowsRoot(root);
  const inSystem32 = base + "\\" + NVIDIA_SMI_WINDOWS.system32;
  if (isFileAt(inSystem32)) return inSystem32;
  const inNvsmi = (/^[A-Za-z]:/.exec(base)?.[0] ?? "C:") + "\\" + NVIDIA_SMI_WINDOWS.nvsmi;
  return isFileAt(inNvsmi) ? inNvsmi : inSystem32;
}

function fileAt(path: string): boolean {
  try { return Deno.statSync(path).isFile; } catch { return false; }
}

/** Audit S2: what DEPLOY's one runner starts (prompit_deploylinux.ts linuxRun and linuxLaunch, which runTool and
 *  launchTool are): on Windows a bare name of WINDOWS_PROGRAMS becomes its full path; anything else is started as given
 *  (a full path, a program PROMPIT found itself, and every name off Windows). */
export function windowsProgram(bin: string, isWin: boolean = Deno.build.os === "windows"): string {
  if (!isWin) return bin;
  const key = bin.toLowerCase().replace(/\.exe$/, "");
  return Object.hasOwn(WINDOWS_PROGRAMS, key) ? windowsTool(WINDOWS_PROGRAMS[key as keyof typeof WINDOWS_PROGRAMS]) : bin;
}

/* prompit_secrets.json is gone with the paid providers that needed it: nothing
   reads a key from disk any more. The environment variables are still consulted
   HERE, for one reason only — they are stripped from every child process so the
   Terminal cannot quietly fall back to per-token billing, and anything the
   engine or a command echoes back is still scrubbed of them.

   The file NAME stays in the sensitive-read list: an operator may still have one
   on disk from an older version, and the model has no business reading it. */
export function getSecret(name: string): string | null {
  if (!envGranted(name)) return null;
  try { const v = Deno.env.get(name); return v ? v.trim() : null; } catch { return null; }
}

/** Extra values (e.g. a user-typed custom bearer token) to scrub from output. */
export const runtimeSecrets = new Set<string>();

export function rememberSecret(v: unknown): void {
  if (typeof v === "string" && v.length >= 6) runtimeSecrets.add(v);
}

/**
 * The forms of one secret worth scrubbing: the value itself, plus the two
 * encodings a model could reach for without being clever — base64 and hex.
 *
 * Still EXACT-VALUE, deliberately: every string here is DERIVED from a secret
 * PROMPIT actually holds, never a pattern that guesses at what a key looks
 * like. Pattern-guessing would corrupt code the operator meant to keep, which
 * is the reason redaction was built this way in the first place. This only
 * widens "the same secret, written differently" — the variant a more capable
 * model would produce, and the one an exact-value scrub used to walk past.
 */
export function secretForms(v: string): string[] {
  const out = [v];
  try { out.push(btoa(v)); } catch { /* non-latin1, no base64 form */ }
  // Base64 of a value embedded mid-stream loses its padding; the body is what
  // survives, so the padding is trimmed rather than matched.
  const b64 = out[1];
  if (b64 && b64.endsWith("=")) out.push(b64.replace(/=+$/, ""));
  const bytes = new TextEncoder().encode(v);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  out.push(hex, hex.toUpperCase());
  // Only forms long enough to be unmistakable: a short hex run is ordinary
  // data, and redacting it would eat legitimate content.
  return out.filter((f) => f && f.length >= 8);
}

/** Every secret value held right now: the two env keys, then each remembered value. */
function heldSecretValues(): string[] {
  const values: string[] = [];
  for (const name of ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
    const v = getSecret(name);
    if (v && v.length >= 6) values.push(v);
  }
  for (const v of runtimeSecrets) values.push(v);
  return values;
}

/**
 * How many characters to hold back at the end of a piece that was redacted whole
 * but has more text to come: one less than the longest form of any secret held
 * now. A secret cut by the piece's end can then only sit in the held part, which
 * goes out with the next piece (or not at all), never half of it in this one.
 * 0 when nothing is held.
 */
export function secretHoldBack(): number {
  let longest = 0;
  for (const v of heldSecretValues()) {
    for (const form of secretForms(v)) longest = Math.max(longest, form.length);
  }
  return Math.max(0, longest - 1);
}

/**
 * v12.112: how many characters at the END of `s` could be the start of a secret
 * that a cut there stopped short: the length of the longest end of `s` that is
 * the beginning (and not the whole) of a form of a secret held now, 0 when none.
 * A whole secret is redactSecrets' to cut; this is only for the half a cut
 * leaves, so that text which merely ends is kept as it was.
 */
export function secretPrefixTail(s: string): number {
  let best = 0;
  for (const v of heldSecretValues()) {
    for (const form of secretForms(v)) {
      for (let k = Math.min(form.length - 1, s.length); k > best; k--) {
        if (s.endsWith(form.slice(0, k))) { best = k; break; }
      }
    }
  }
  return best;
}

export function redactSecrets(s: string): string {
  if (!s) return s;
  let out = s;
  const values = heldSecretValues();
  for (const v of values) {
    for (const form of secretForms(v)) out = out.split(form).join("***REDACTED***");
  }
  return out;
}
