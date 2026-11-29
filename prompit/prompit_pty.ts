// PROMPIT — pseudo-terminal backend.
//
// This module exists for exactly one feature: running the official `claude`
// CLI interactively inside PROMPIT, so that it bills against the operator's
// Claude subscription instead of a per-token API key. Claude Code's
// interactive interface is a full-screen terminal program; it refuses to start
// when its stdin is a plain pipe. Nothing in Deno's standard library can give a
// child process a real console, so on Windows this module drives ConPTY — the
// pseudo-console API that has shipped in kernel32 since Windows 10 1809 —
// through Deno's FFI, and on Linux (v12.11) a /dev/ptmx pseudo terminal
// through libc, the same way. macOS has neither backend yet.
//
// WHY A SEPARATE FILE
//   prompit_server.ts is already very large, and FFI is the one part of PROMPIT
//   that steps outside Deno's sandbox. Keeping it here means the dangerous
//   surface is one file you can read end to end, and the server can be type
//   checked and tested without ever loading kernel32.
//
// WHAT IS AND IS NOT VERIFIED
//   Everything below the "pure helpers" banner is covered by the offline test
//   suite and runs on any platform. The Win32 section CANNOT be exercised on
//   anything but Windows, and the machine this was written on is not Windows.
//   Treat `Win32PtyBackend` as unverified until it has been run on the target
//   machine. Nothing here pretends otherwise.
//
// TRUST MODEL — READ THIS
//   A process started through this module is a real interactive terminal. It
//   is NOT inside PROMPIT's path sandbox, it does NOT go through the shell
//   confirmation dialog, and its output is NOT passed through redactSecrets on
//   the way to the screen. It is the operator's own CLI, with the operator's
//   own privileges, in a window PROMPIT happens to draw. The only thing PROMPIT
//   decides is the working directory and that a couple of API-key variables
//   are removed from the environment it inherits.

/* ============================ shared types ============================ */

export interface PtySpawnOptions {
  /** Absolute path to the executable to run. Never a bare name: Windows
   *  resolves a bare name against the current directory first, and the cwd
   *  here is a project folder that a model writes to. On POSIX an empty
   *  string means the operator's own login shell ($SHELL, else /bin/sh). */
  file: string;
  /** Arguments, already split. Quoting for the Windows command line is done
   *  here, not by the caller. Ignored when `commandLine` is given. */
  args: string[];
  /** The complete command line, when the caller has already built it. It
   *  reaches CreateProcessW unaltered: running a finished line back through
   *  the CRT quoter would escape quotes it already carries. The terminal
   *  builds its own (the quoted shell path) and leaves `args` empty. */
  commandLine?: string;
  /** Working directory. Must exist; the backend does not create it. */
  cwd: string;
  cols: number;
  rows: number;
  /** Variable names removed from the inherited environment block. */
  stripEnv: string[];
  /** Called with raw bytes as they arrive. Never decoded here — a UTF-8
   *  sequence can straddle a read boundary, and only the terminal emulator on
   *  the other end knows how to hold the remainder. */
  onData: (chunk: Uint8Array) => void;
  /** Called exactly once, with the process exit code (or -1 if it could not
   *  be determined). Guaranteed to fire even when spawn fails after the
   *  process was created. */
  onExit: (code: number) => void;
}

export interface PtyHandle {
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Kills the process and everything it started, then releases every handle.
   *  Safe to call more than once. */
  kill(): void;
  readonly alive: boolean;
}

export interface PtyBackend {
  /** Why this backend cannot be used here, or null if it can. Checked before
   *  anything is allocated so the operator gets one clear sentence instead of
   *  a stack trace. */
  unavailable(): string | null;
  /** Anything the backend must learn by running a program before its first
   *  spawn (v12.11, POSIX: whether a systemd user scope can hold the tree).
   *  Awaited by the caller; spawn itself stays synchronous. */
  prepare?(): Promise<void>;
  /** How closing a terminal takes down what it started, for the log. */
  cleanup?(): string;
  spawn(opts: PtySpawnOptions): PtyHandle;
}

/* ============================ pure helpers ============================ */
/* Everything in this section is platform independent and directly tested. */

/** Largest terminal PROMPIT will ask for. ConPTY takes a COORD of two signed
 *  16-bit fields, so anything at or above 32768 wraps to a negative size and
 *  the console host rejects it. These bounds are far below that and are also
 *  simply sane: a zero-column terminal makes every emulator divide by zero. */
export const PTY_MIN_COLS = 2;
export const PTY_MIN_ROWS = 1;
export const PTY_MAX_COLS = 1000;
export const PTY_MAX_ROWS = 500;

export function clampCols(n: unknown): number {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v)) return 80;
  return Math.max(PTY_MIN_COLS, Math.min(v, PTY_MAX_COLS));
}

export function clampRows(n: unknown): number {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v)) return 24;
  return Math.max(PTY_MIN_ROWS, Math.min(v, PTY_MAX_ROWS));
}

/**
 * Pack a COORD into the 32 bits the calling convention actually passes.
 *
 * `CreatePseudoConsole` and `ResizePseudoConsole` take `COORD` — two SHORTs —
 * BY VALUE. Both the x64 and the x86 Windows calling conventions hand a
 * four-byte struct over as a single four-byte unit, X in the low half. Passing
 * it as a plain i32 is therefore not a trick, it is the same bytes in the same
 * register, and it avoids depending on Deno's struct-by-value support, which
 * is the piece of its FFI most likely to change under us.
 *
 * X is columns, Y is rows. Getting that pair the wrong way round produces a
 * terminal that looks almost right and wraps every line in the wrong place, so
 * it has its own test.
 */
export function packCoord(cols: number, rows: number): number {
  const x = clampCols(cols) & 0xffff;
  const y = clampRows(rows) & 0xffff;
  // >>> 0 keeps it an unsigned 32-bit value; Deno's "i32" accepts either, but
  // a negative number here would be a silent sign-extension bug on the way in.
  return ((y << 16) | x) >>> 0;
}

/**
 * Quote one argument the way the Microsoft C runtime parses it back.
 *
 * CreateProcessW takes a single string, and every well-behaved program splits
 * it again with the CRT rules. Those rules are: backslashes are literal EXCEPT
 * immediately before a double quote, where each pair collapses to one and an
 * odd one escapes the quote. So a run of backslashes that ends at a quote — or
 * at the closing quote we add — has to be doubled, and nowhere else.
 */
export function quoteWindowsArg(arg: string): string {
  // An empty argument still has to occupy a slot, and only quotes can do that.
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes++;
      continue;
    }
    if (ch === '"') {
      // Double the run, then escape the quote itself.
      out += "\\".repeat(slashes * 2 + 1) + '"';
      slashes = 0;
      continue;
    }
    out += "\\".repeat(slashes) + ch;
    slashes = 0;
  }
  // Trailing backslashes sit against the closing quote, so they double too.
  out += "\\".repeat(slashes * 2) + '"';
  return out;
}

/** The whole command line for CreateProcessW: program first, then arguments,
 *  each quoted independently. */
export function buildCommandLine(file: string, args: string[]): string {
  return [file, ...args].map(quoteWindowsArg).join(" ");
}

/**
 * Remove named variables from a Windows environment block.
 *
 * The block is `name=value\0name=value\0...\0`, UTF-16. Two details bite:
 *
 *  * Entries that BEGIN with `=` are real and must survive. Windows keeps the
 *    per-drive current directory in variables literally named `=C:`, and a
 *    child that loses them resolves relative paths differently.
 *  * The block ends with an empty entry, i.e. a second NUL. Rebuilding it
 *    without that terminator hands CreateProcessW a block with no end.
 *
 * Names are matched case-insensitively, because Windows environment variables
 * are.
 */
export function filterEnvBlock(entries: string[], strip: string[]): string[] {
  const drop = new Set(strip.map((s) => s.toLowerCase()));
  return entries.filter((entry) => {
    if (entry === "") return false;            // the terminator, re-added later
    if (entry.startsWith("=")) return true;    // per-drive cwd, always kept
    const eq = entry.indexOf("=");
    if (eq <= 0) return true;                  // malformed; pass it through
    return !drop.has(entry.slice(0, eq).toLowerCase());
  });
}

/**
 * UTF-16 code units to a string, in chunks.
 *
 * `String.fromCharCode(...units)` is the obvious one-liner and it is a latent
 * crash: spreading an array into a call passes one argument per element, and
 * PATH alone is routinely tens of thousands of characters on a developer
 * machine. Past the engine's argument limit that throws RangeError, so the
 * terminal would work on a tidy machine and fail on a busy one. Chunked, it
 * cannot.
 */
export function decodeWide(units: Uint16Array): string {
  const CHUNK = 4096;
  if (units.length <= CHUNK) return String.fromCharCode(...units);
  let out = "";
  for (let i = 0; i < units.length; i += CHUNK) {
    out += String.fromCharCode(...units.subarray(i, Math.min(i + CHUNK, units.length)));
  }
  return out;
}

/** Split a UTF-16 environment block into its entries, stopping at the double
 *  NUL that ends it. */
export function splitEnvBlock(units: Uint16Array): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < units.length; i++) {
    if (units[i] !== 0) continue;
    if (i === start) break;                    // empty entry: end of block
    out.push(decodeWide(units.subarray(start, i)));
    start = i + 1;
  }
  return out;
}

/** Rebuild a block from entries, with both terminators. */
export function joinEnvBlock(entries: string[]): Uint16Array {
  let total = 1;                               // the final empty entry
  for (const e of entries) total += e.length + 1;
  const out = new Uint16Array(total);
  let i = 0;
  for (const e of entries) {
    for (let k = 0; k < e.length; k++) out[i++] = e.charCodeAt(k);
    out[i++] = 0;
  }
  out[i] = 0;
  return out;
}

/** UTF-16LE, NUL terminated — the shape every W-suffixed Win32 entry point
 *  wants. */
export function wide(s: string): Uint16Array {
  const out = new Uint16Array(s.length + 1);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  out[s.length] = 0;
  return out;
}

/**
 * A bounded window of the most recent output.
 *
 * Reloading the page drops the WebSocket, and PROMPIT deliberately keeps the
 * terminal process running across that — losing a live Claude Code session to
 * an accidental F5 would be indefensible. What the reconnecting page needs is
 * the screen as it stands, which for a full-screen program means enough recent
 * bytes to include its last full repaint. Bytes, not lines: this is a stream of
 * escape sequences, and cutting it on a line boundary is meaningless.
 *
 * The cut can land inside an escape sequence or a UTF-8 character. The emulator
 * on the other end discards the partial head, which costs at most a few
 * mangled cells on the first row before the program's next repaint fixes it.
 * That is the accepted price of replaying a byte stream from the middle.
 */
export class OutputWindow {
  #chunks: Uint8Array[] = [];
  #bytes = 0;
  constructor(readonly limit: number) {}

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes > this.limit && this.#chunks.length > 1) {
      this.#bytes -= this.#chunks.shift()!.length;
    }
    // A single chunk larger than the whole window: keep only its tail.
    if (this.#bytes > this.limit && this.#chunks.length === 1) {
      const only = this.#chunks[0];
      this.#chunks[0] = only.subarray(only.length - this.limit);
      this.#bytes = this.limit;
    }
  }

  get bytes(): number { return this.#bytes; }

  snapshot(): Uint8Array {
    const out = new Uint8Array(this.#bytes);
    let i = 0;
    for (const c of this.#chunks) { out.set(c, i); i += c.length; }
    return out;
  }

  clear(): void { this.#chunks = []; this.#bytes = 0; }
}

/* ====================== Win32 ConPTY backend ====================== */
/* NOT EXERCISED BY THE TEST SUITE. See the header. */

const IS_WINDOWS = Deno.build.os === "windows";

/** ProcThreadAttributeValue(ProcThreadAttributePseudoConsole=22, thread=0,
 *  input=1, additive=0) == 22 | PROC_THREAD_ATTRIBUTE_INPUT(0x20000). */
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
const EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;
const ERROR_INSUFFICIENT_BUFFER = 122;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
const JobObjectExtendedLimitInformation = 9;
/** What AssignProcessToJobObject needs on the process handle:
 *  PROCESS_SET_QUOTA | PROCESS_TERMINATE. */
const PROCESS_SET_QUOTA_AND_TERMINATE = 0x0100 | 0x0001;
/* The restricted child (v11.15). */
const CREATE_SUSPENDED = 0x00000004;
const CREATE_NO_WINDOW = 0x08000000;
const STARTF_USESTDHANDLES = 0x00000100;
const HANDLE_FLAG_INHERIT = 0x00000001;
/** TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT */
const TOKEN_ACCESS_FOR_RESTRICT = 0x0001 | 0x0002 | 0x0008 | 0x0080;
const DISABLE_MAX_PRIVILEGE = 0x1;
const LUA_TOKEN = 0x4;
const TokenIntegrityLevel = 25;
const SE_GROUP_INTEGRITY = 0x00000020;
/** The mandatory label SID for Low integrity. */
const LOW_INTEGRITY_SID = "S-1-16-4096";
const INFINITE = 0xffffffff;

/* Struct sizes for x64. Each one is spelled out with its field offsets in the
 * comment so a reader can check the arithmetic instead of trusting it. PROMPIT
 * refuses to run this backend on a 32-bit process (see unavailable()), because
 * these numbers are wrong there and a wrong `cb` is not an error Windows
 * reports, it is a struct read past its end. */

/* STARTUPINFOW: cb 0, lpReserved 8, lpDesktop 16, lpTitle 24, dwX 32, dwY 36,
 * dwXSize 40, dwYSize 44, dwXCountChars 48, dwYCountChars 52,
 * dwFillAttribute 56, dwFlags 60, wShowWindow 64, cbReserved2 66,
 * lpReserved2 72, hStdInput 80, hStdOutput 88, hStdError 96  => 104
 * STARTUPINFOEXW adds lpAttributeList at 104                 => 112 */
const SIZEOF_STARTUPINFOEXW = 112;
const OFF_SI_CB = 0;
const OFF_SI_ATTRLIST = 104;
/* The plain STARTUPINFOW the restricted child uses: no attribute list. */
const SIZEOF_STARTUPINFOW = 104;
const OFF_SI_FLAGS = 60;
const OFF_SI_STDIN = 80;
const OFF_SI_STDOUT = 88;
const OFF_SI_STDERR = 96;
/* SECURITY_ATTRIBUTES: nLength 0 (u32), lpSecurityDescriptor 8, bInheritHandle 16 => 24 */
const SIZEOF_SECURITY_ATTRIBUTES = 24;
/* TOKEN_MANDATORY_LABEL: SID_AND_ATTRIBUTES { Sid 0, Attributes 8 } => 16 */
const SIZEOF_TOKEN_MANDATORY_LABEL = 16;

/* PROCESS_INFORMATION: hProcess 0, hThread 8, dwProcessId 16, dwThreadId 20 */
const SIZEOF_PROCESS_INFORMATION = 24;

/* JOBOBJECT_EXTENDED_LIMIT_INFORMATION:
 *   JOBOBJECT_BASIC_LIMIT_INFORMATION 0..64 (LimitFlags at 16)
 *   IO_COUNTERS                      64..112
 *   ProcessMemoryLimit 112, JobMemoryLimit 120,
 *   PeakProcessMemoryUsed 128, PeakJobMemoryUsed 136          => 144 */
const SIZEOF_JOBOBJECT_EXTENDED_LIMIT_INFORMATION = 144;
const OFF_JOB_LIMIT_FLAGS = 16;
/* Inside the BASIC block: PerProcessUserTimeLimit 0, PerJobUserTimeLimit 8,
 * LimitFlags 16, MinimumWorkingSetSize 24, MaximumWorkingSetSize 32,
 * ActiveProcessLimit 40, Affinity 48, PriorityClass 56, SchedulingClass 60. */
const OFF_JOB_ACTIVE_PROCESS_LIMIT = 40;
const OFF_JOB_MEMORY_LIMIT = 120;

const KERNEL32_SYMBOLS = {
  CreatePipe: {
    parameters: ["pointer", "pointer", "pointer", "u32"],
    result: "i32",
  },
  /** How much physical RAM this machine has (v12.16), for sizing llama-server's
   *  host prompt cache. In every Windows kernel32, so it cannot fail this dlopen. */
  GlobalMemoryStatusEx: {
    parameters: ["buffer"],
    result: "i32",
  },
  CreatePseudoConsole: {
    // COORD by value, packed into the i32 the ABI actually passes. See packCoord.
    parameters: ["i32", "pointer", "pointer", "u32", "pointer"],
    result: "i32",
  },
  ResizePseudoConsole: {
    parameters: ["pointer", "i32"],
    result: "i32",
  },
  /** Used only to answer "does this process own a console". See the note in
   *  win32Unavailable: without one, a child never attaches to the pseudo
   *  console and the failure is completely silent. */
  GetConsoleWindow: {
    parameters: [],
    result: "pointer",
  },
  /** With GetConsoleMode, these answer "are this process's own standard handles
   *  real console handles". See win32Unavailable: if they are redirected, a
   *  child never attaches to the pseudo console and nothing reports an error. */
  GetStdHandle: {
    parameters: ["i32"],
    result: "pointer",
  },
  GetConsoleMode: {
    parameters: ["pointer", "pointer"],
    result: "i32",
  },
  ClosePseudoConsole: {
    parameters: ["pointer"],
    result: "void",
    // Documented to block until the attached client has detached. On the event
    // loop that is a frozen server, so it never runs there.
    nonblocking: true,
  },
  InitializeProcThreadAttributeList: {
    parameters: ["pointer", "u32", "u32", "pointer"],
    result: "i32",
  },
  UpdateProcThreadAttribute: {
    parameters: ["pointer", "u32", "usize", "pointer", "usize", "pointer", "pointer"],
    result: "i32",
  },
  DeleteProcThreadAttributeList: {
    parameters: ["pointer"],
    result: "void",
  },
  CreateProcessW: {
    parameters: [
      "pointer", "pointer", "pointer", "pointer", "i32",
      "u32", "pointer", "pointer", "pointer", "pointer",
    ],
    result: "i32",
  },
  GetEnvironmentStringsW: { parameters: [], result: "pointer" },
  FreeEnvironmentStringsW: { parameters: ["pointer"], result: "i32" },
  GetEnvironmentVariableW: {
    parameters: ["pointer", "pointer", "u32"],
    result: "u32",
  },
  ReadFile: {
    parameters: ["pointer", "pointer", "u32", "pointer", "pointer"],
    result: "i32",
    nonblocking: true,
  },
  WriteFile: {
    parameters: ["pointer", "pointer", "u32", "pointer", "pointer"],
    result: "i32",
    nonblocking: true,
  },
  WaitForSingleObject: {
    parameters: ["pointer", "u32"],
    result: "u32",
    nonblocking: true,
  },
  GetExitCodeProcess: { parameters: ["pointer", "pointer"], result: "i32" },
  TerminateProcess: { parameters: ["pointer", "u32"], result: "i32" },
  CloseHandle: { parameters: ["pointer"], result: "i32" },
  CreateJobObjectW: { parameters: ["pointer", "pointer"], result: "pointer" },
  SetInformationJobObject: {
    parameters: ["pointer", "i32", "pointer", "u32"],
    result: "i32",
  },
  AssignProcessToJobObject: {
    parameters: ["pointer", "pointer"],
    result: "i32",
  },
  OpenProcess: { parameters: ["u32", "i32", "u32"], result: "pointer" },
  GetLastError: { parameters: [], result: "u32" },
  GetCurrentProcess: { parameters: [], result: "pointer" },
  SetHandleInformation: { parameters: ["pointer", "u32", "u32"], result: "i32" },
  ResumeThread: { parameters: ["pointer"], result: "u32" },
  LocalFree: { parameters: ["pointer"], result: "pointer" },
} as const;

/** advapi32: the token half of the restricted child. Loaded on first use
 *  under the same bare --allow-ffi; a missing symbol fails the dlopen and is
 *  reported like kernel32's. */
const ADVAPI32_SYMBOLS = {
  OpenProcessToken: { parameters: ["pointer", "u32", "pointer"], result: "i32" },
  CreateRestrictedToken: {
    parameters: ["pointer", "u32", "u32", "pointer", "u32", "pointer", "u32", "pointer", "pointer"],
    result: "i32",
  },
  SetTokenInformation: { parameters: ["pointer", "i32", "pointer", "u32"], result: "i32" },
  ConvertStringSidToSidW: { parameters: ["pointer", "pointer"], result: "i32" },
  CreateProcessAsUserW: {
    parameters: ["pointer", "pointer", "pointer", "pointer", "pointer", "i32", "u32", "pointer", "pointer", "pointer", "pointer"],
    result: "i32",
  },
} as const;
type Advapi32 = Deno.DynamicLibrary<typeof ADVAPI32_SYMBOLS>["symbols"];
let adv: Advapi32 | null = null;
let advError: string | null = null;

type Kernel32 = Deno.DynamicLibrary<typeof KERNEL32_SYMBOLS>["symbols"];

let k32: Kernel32 | null = null;
let k32Error: string | null = null;

/** Candidate absolute paths for kernel32, most specific first.
 *
 *  Deno matches --allow-ffi against the string handed to dlopen, so the path
 *  PROMPIT opens has to be the same one prompit.bat allowed. The launcher grants
 *  `%SystemRoot%\System32\kernel32.dll`, and SystemRoot is read the same
 *  permission-guarded way the rest of the server reads environment variables —
 *  never unguarded, because --no-prompt turns an ungranted read into a throw
 *  during startup, which is exactly the class of bug that once made PROMPIT
 *  refuse to boot. */
export function kernel32Candidates(systemRoot: string | null): string[] {
  const roots = [systemRoot, "C:\\Windows"].filter((r): r is string => !!r);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of roots) {
    const trimmed = r.replace(/[\\/]+$/, "");
    const p = `${trimmed}\\System32\\kernel32.dll`;
    if (seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push(p);
  }
  // Last resort: the loader will hand back the already-mapped copy. Only
  // reached if someone granted a bare --allow-ffi.
  out.push("kernel32.dll");
  return out;
}

function loadKernel32(systemRoot: string | null): Kernel32 | null {
  if (k32) return k32;
  if (k32Error) return null;
  const tried: string[] = [];
  for (const path of kernel32Candidates(systemRoot)) {
    // Ask first. dlopen without permission throws, and with --no-prompt there
    // is no dialog to grant it — the throw is all the operator would see.
    let granted = false;
    try {
      granted = Deno.permissions.querySync({ name: "ffi", path }).state === "granted";
    } catch { granted = false; }
    if (!granted) { tried.push(`${path} (not allowed)`); continue; }
    try {
      k32 = Deno.dlopen(path, KERNEL32_SYMBOLS).symbols;
      return k32;
    } catch (e) {
      // A missing CreatePseudoConsole fails the whole dlopen, which is the
      // signal that this Windows is older than 1809.
      tried.push(`${path} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  k32Error =
    "PROMPIT could not open kernel32 for the terminal. Tried: " + tried.join("; ") +
    ". prompit.bat must pass a BARE --allow-ffi (not --allow-ffi=<path>) and " +
    "--allow-env=SystemRoot, and the pseudo-console API needs Windows 10 1809 " +
    "or newer. A scoped grant is not enough: it permits dlopen of that one " +
    "library, but Deno gates UnsafePointer.of/value/create on the unscoped " +
    "permission, and driving ConPTY is nothing but pointer work.";
  return null;
}

/** The reason this backend cannot run here, or null. Separated from spawn so
 *  the UI can say why the terminal is unavailable before anything is
 *  allocated. */
export function win32Unavailable(systemRoot: string | null): string | null {
  if (!IS_WINDOWS) {
    return "The Claude Code terminal is a Windows feature: it needs the " +
      "pseudo-console API, and this build of PROMPIT is running on " +
      Deno.build.os + ".";
  }
  // The struct offsets above are x64. Rather than carry a second set of
  // numbers that nobody can test, refuse the 32-bit case outright.
  if (Deno.build.arch !== "x86_64" && Deno.build.arch !== "aarch64") {
    return "The Claude Code terminal needs a 64-bit Deno; this one is " +
      Deno.build.arch + ".";
  }
  const k = loadKernel32(systemRoot);
  if (!k) return k32Error;
  // MEASURED, not assumed. When the host process owns no console,
  // CreatePseudoConsole still succeeds, the attribute list is still accepted and
  // CreateProcessW still returns success — but the child attaches to nothing and
  // its output goes to the parent's stdout instead of the pseudo console. Not
  // one call reports an error, so the terminal simply sits there blank for ever.
  // A C# reference implementation of the same sequence behaves identically, so
  // this is the environment, not the binding. Refuse up front and say why.
  // Compared against null rather than read through Deno.UnsafePointer.value:
  // a "pointer" result already arrives as null when it is NULL, and the
  // UnsafePointer helpers are gated on UNSCOPED --allow-ffi, so using one here
  // would throw before this check could ever report anything.
  if (k.GetConsoleWindow() === null) {
    return "PROMPIT was started without a console window, and Windows will not " +
      "attach a terminal to a process that has none. Start PROMPIT with " +
      "prompit.bat from a command prompt rather than from a shortcut or service " +
      "that hides the window.";
  }
  // MEASURED, and the subtler half of the same trap. Owning a console is not
  // enough: the standard handles must BE that console. With them redirected —
  // `prompit.bat > log.txt 2>&1` is the obvious way to get there — every call in
  // the spawn path still returns success, the pseudo console is still created,
  // and the child still starts. It simply attaches to nothing, prints down the
  // redirect instead, and dies. A/B measured on one machine, one console, one
  // binary: console stdout gives a live session, redirected stdout gives exit
  // code 1 and nothing but the pseudo console's own escape codes.
  const mode = new Uint8Array(4);
  const STD_OUTPUT_HANDLE = -11, STD_INPUT_HANDLE = -10;
  const outIsConsole = k.GetConsoleMode(k.GetStdHandle(STD_OUTPUT_HANDLE), ptr(mode)) !== 0;
  const inIsConsole = k.GetConsoleMode(k.GetStdHandle(STD_INPUT_HANDLE), ptr(mode)) !== 0;
  if (!outIsConsole || !inIsConsole) {
    return "PROMPIT's own output is redirected to a file or a pipe, and Windows " +
      "will not attach a terminal to a process in that state, it would start " +
      "and then print into the redirect instead of into the panel. Run " +
      "prompit.bat on its own, without `> log.txt` or piping it into anything.";
  }
  return null;
}

function ptr(buf: ArrayBufferView): Deno.PointerValue {
  // Deno's typings require ArrayBufferView<ArrayBuffer>, because a view could in
  // principle sit on a SharedArrayBuffer, which FFI will not take. Nothing in
  // this module ever allocates one. The narrowing happens once here rather than
  // at ~30 call sites.
  return Deno.UnsafePointer.of(buf as ArrayBufferView<ArrayBuffer>);
}

function handleFrom(buf: Uint8Array, offset = 0): Deno.PointerValue {
  const v = new DataView(buf.buffer, buf.byteOffset + offset, 8).getBigUint64(0, true);
  return v === 0n ? null : Deno.UnsafePointer.create(v);
}

class Win32Pty implements PtyHandle {
  #k: Kernel32;
  #hPC: Deno.PointerValue = null;
  #hIn: Deno.PointerValue = null;      // our end: we write, ConPTY reads
  #hOut: Deno.PointerValue = null;     // our end: ConPTY writes, we read
  #hProcess: Deno.PointerValue = null;
  #hThread: Deno.PointerValue = null;
  #hJob: Deno.PointerValue = null;
  /** Held so V8 cannot collect a buffer Windows still has a pointer into. */
  #pinned: unknown[] = [];
  #attrList: Uint8Array | null = null;
  #dead = false;
  #exitReported = false;
  /** Whether the read pump / exit watcher are running and therefore own hOut /
   *  hProcess. Before they start — every failure path inside #start — nobody
   *  else would ever close those two, so #release has to. */
  #pumpRunning = false;
  #watchRunning = false;
  #onExit: (code: number) => void;

  constructor(k: Kernel32, opts: PtySpawnOptions) {
    this.#k = k;
    this.#onExit = opts.onExit;
    try {
      this.#start(opts);
    } catch (e) {
      // Partial construction must not leak handles or leave the caller waiting
      // for an exit that will never come.
      this.#release();
      this.#dead = true;
      throw e;
    }
  }

  get alive(): boolean { return !this.#dead; }

  #fail(what: string): never {
    const code = Number(this.#k.GetLastError());
    throw new Error(`${what} failed (Windows error ${code})`);
  }

  #start(opts: PtySpawnOptions): void {
    const k = this.#k;

    // --- pipes ---------------------------------------------------------
    // Two one-way pipes. PROMPIT keeps inWrite and outRead; the pseudo console
    // takes inRead and outWrite and duplicates them, so our copies of those
    // two are closed immediately afterwards. Holding them open is the classic
    // ConPTY leak: the read end never sees end-of-file, so the reader thread
    // hangs for ever after the child exits.
    const inRead = new Uint8Array(8), inWrite = new Uint8Array(8);
    const outRead = new Uint8Array(8), outWrite = new Uint8Array(8);
    if (!k.CreatePipe(ptr(inRead), ptr(inWrite), null, 0)) this.#fail("CreatePipe (input)");
    if (!k.CreatePipe(ptr(outRead), ptr(outWrite), null, 0)) {
      k.CloseHandle(handleFrom(inRead));
      k.CloseHandle(handleFrom(inWrite));
      this.#fail("CreatePipe (output)");
    }
    this.#hIn = handleFrom(inWrite);
    this.#hOut = handleFrom(outRead);

    // --- pseudo console ------------------------------------------------
    const hPCbuf = new Uint8Array(8);
    const hr = k.CreatePseudoConsole(
      packCoord(opts.cols, opts.rows),
      handleFrom(inRead),
      handleFrom(outWrite),
      0,
      ptr(hPCbuf),
    );
    // Our duplicates are surplus whether it worked or not.
    k.CloseHandle(handleFrom(inRead));
    k.CloseHandle(handleFrom(outWrite));
    if (hr !== 0) throw new Error(`CreatePseudoConsole failed (HRESULT 0x${(hr >>> 0).toString(16)})`);
    this.#hPC = handleFrom(hPCbuf);

    // --- attribute list carrying the pseudo console --------------------
    const sizeBuf = new Uint8Array(8);
    // First call is EXPECTED to fail: it exists to report the size.
    k.InitializeProcThreadAttributeList(null, 1, 0, ptr(sizeBuf));
    const lastErr = Number(k.GetLastError());
    const attrSize = Number(new DataView(sizeBuf.buffer).getBigUint64(0, true));
    if (lastErr !== ERROR_INSUFFICIENT_BUFFER || attrSize === 0) {
      throw new Error(`InitializeProcThreadAttributeList would not report a size (Windows error ${lastErr})`);
    }
    const attrList = new Uint8Array(attrSize);
    this.#attrList = attrList;
    this.#pinned.push(attrList);
    if (!k.InitializeProcThreadAttributeList(ptr(attrList), 1, 0, ptr(sizeBuf))) {
      this.#attrList = null;               // never initialised: must not Delete
      this.#fail("InitializeProcThreadAttributeList");
    }
    if (!k.UpdateProcThreadAttribute(
      ptr(attrList), 0, BigInt(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE),
      this.#hPC, 8n, null, null,
    )) this.#fail("UpdateProcThreadAttribute");

    // --- environment ---------------------------------------------------
    // The child inherits this process's environment with a couple of names
    // removed. ANTHROPIC_API_KEY is the important one: Claude Code prefers an
    // API key when it finds one, and the entire point of this feature is that
    // it must not — the operator is paying for a subscription. GEMINI_API_KEY
    // goes too, matching what PROMPIT already does for every other child it
    // starts. This reads the block through kernel32 rather than Deno.env, so
    // it needs no --allow-env of its own.
    const envBlock = this.#buildEnv(opts.stripEnv);
    this.#pinned.push(envBlock);

    // --- startup info --------------------------------------------------
    const si = new Uint8Array(SIZEOF_STARTUPINFOEXW);
    const siView = new DataView(si.buffer);
    siView.setUint32(OFF_SI_CB, SIZEOF_STARTUPINFOEXW, true);
    const attrPtr = ptr(attrList);
    siView.setBigUint64(
      OFF_SI_ATTRLIST,
      attrPtr === null ? 0n : Deno.UnsafePointer.value(attrPtr),
      true,
    );
    this.#pinned.push(si);

    const pi = new Uint8Array(SIZEOF_PROCESS_INFORMATION);
    this.#pinned.push(pi);

    // CreateProcessW writes into the command line buffer, so it must be our
    // own writable copy — which `wide` already gives us.
    const cmdLine = wide(opts.commandLine ?? buildCommandLine(opts.file, opts.args));
    const cwd = wide(opts.cwd);
    this.#pinned.push(cmdLine, cwd);

    const ok = k.CreateProcessW(
      null,                 // lpApplicationName: the path is in the command line
      ptr(cmdLine),
      null, null,
      0,                    // bInheritHandles: ConPTY duplicated what it needs
      EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
      ptr(envBlock),
      ptr(cwd),
      ptr(si),
      ptr(pi),
    );
    if (!ok) this.#fail("CreateProcessW");

    this.#hProcess = handleFrom(pi, 0);
    this.#hThread = handleFrom(pi, 8);

    // --- job object, so closing the terminal closes everything ----------
    // Killing the process alone leaves whatever it started behind. A job with
    // KILL_ON_JOB_CLOSE means one CloseHandle takes the whole tree with it,
    // including the case where PROMPIT itself dies unexpectedly.
    //
    // A failure here is NOT fatal: the terminal still works, it just cannot
    // guarantee the clean-up. Saying so is better than refusing to start.
    this.#hJob = k.CreateJobObjectW(null, null);
    if (this.#hJob) {
      const info = new Uint8Array(SIZEOF_JOBOBJECT_EXTENDED_LIMIT_INFORMATION);
      new DataView(info.buffer).setUint32(OFF_JOB_LIMIT_FLAGS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
      const set = k.SetInformationJobObject(
        this.#hJob, JobObjectExtendedLimitInformation, ptr(info), info.length,
      );
      if (!set || !k.AssignProcessToJobObject(this.#hJob, this.#hProcess)) {
        k.CloseHandle(this.#hJob);
        this.#hJob = null;
      }
    }

    // The primary thread handle is of no further use; the process handle is
    // what everything below waits on.
    if (this.#hThread) { k.CloseHandle(this.#hThread); this.#hThread = null; }

    // From here the two loops own hOut and hProcess respectively; #release
    // must stop touching them. Set before the calls, not after: #pumpOutput is
    // async and its first await can yield straight back into a kill().
    this.#pumpRunning = true;
    this.#watchRunning = true;
    this.#pumpOutput(opts.onData);
    this.#watchExit();
  }

  #buildEnv(strip: string[]): Uint16Array {
    const k = this.#k;
    const base = k.GetEnvironmentStringsW();
    if (!base) {
      // Losing the environment entirely would start claude without PATH or
      // USERPROFILE, which fails in a way that looks like a bug in claude.
      throw new Error("GetEnvironmentStringsW returned nothing");
    }
    try {
      const view = new Deno.UnsafePointerView(base);
      // Walk for the double NUL. There is no API that reports the length, so
      // this reads 16 bits at a time and stops at the terminator — capped, so
      // a corrupt block cannot spin for ever.
      const MAX_UNITS = 1 << 20;               // 2 MB of environment is absurd already
      const units: number[] = [];
      let prevZero = false;
      for (let i = 0; i < MAX_UNITS; i++) {
        const u = view.getUint16(i * 2);
        if (u === 0) {
          if (prevZero) break;
          prevZero = true;
        } else {
          prevZero = false;
        }
        units.push(u);
      }
      const entries = splitEnvBlock(Uint16Array.from(units));
      return joinEnvBlock(filterEnvBlock(entries, strip));
    } finally {
      k.FreeEnvironmentStringsW(base);
    }
  }

  /** One outstanding ReadFile at a time, on Deno's blocking-call thread pool
   *  so the event loop keeps serving the UI. The loop ends when the pipe
   *  breaks, which is what ClosePseudoConsole and the child's exit both cause.
   *
   *  This loop OWNS hOut and closes it on the way out. Nothing else may: a
   *  handle closed while a read is parked on it is undefined behaviour on
   *  Windows, and #release can run at any moment. Same rule for hProcess in
   *  #watchExit below. Each handle has exactly one closer, and it is whoever
   *  is blocked on it. */
  async #pumpOutput(onData: (c: Uint8Array) => void): Promise<void> {
    const k = this.#k;
    const buf = new Uint8Array(65536);
    const got = new Uint8Array(4);
    const h = this.#hOut;
    const bufPtr = ptr(buf), gotPtr = ptr(got);
    const gotView = new DataView(got.buffer);
    try {
      for (;;) {
        let ok = 0;
        try {
          ok = await k.ReadFile(h, bufPtr, buf.length, gotPtr, null);
        } catch { break; }                     // library closed under us
        if (!ok) break;                        // broken pipe: the usual ending
        const n = gotView.getUint32(0, true);
        if (n === 0) break;                    // end of file
        // slice(), not subarray(): the buffer is reused on the very next pass
        // and the consumer may still be holding this chunk.
        try { onData(buf.slice(0, n)); } catch { /* a consumer fault is not ours */ }
      }
    } finally {
      this.#pumpRunning = false;
      this.#hOut = null;
      try { if (h) k.CloseHandle(h); } catch { /* ignore */ }
    }
  }

  /** Owns hProcess: see the note on #pumpOutput. */
  async #watchExit(): Promise<void> {
    const k = this.#k;
    const h = this.#hProcess;
    try { await k.WaitForSingleObject(h, INFINITE); } catch { /* closing */ }
    let code = -1;
    try {
      const out = new Uint8Array(4);
      if (h && k.GetExitCodeProcess(h, ptr(out))) {
        code = new DataView(out.buffer).getUint32(0, true) | 0;
      }
    } catch { /* leave it at -1 */ }
    this.#watchRunning = false;
    this.#hProcess = null;
    try { if (h) k.CloseHandle(h); } catch { /* ignore */ }
    this.#finish(code);
  }

  #finish(code: number): void {
    if (this.#exitReported) return;
    this.#exitReported = true;
    this.#dead = true;
    this.#release();
    try { this.#onExit(code); } catch { /* consumer fault */ }
  }

  /**
   * Writes are queued and drained one at a time.
   *
   * Two reasons, both real. WriteFile on a pipe is allowed to accept fewer
   * bytes than it was given, so a single call is not a write — a paste of a
   * few kilobytes is exactly where that shows up, and the dropped tail would
   * look like the terminal swallowing characters. And two writes in flight at
   * once can interleave in the pipe, which reorders the operator's keystrokes.
   * Serialising both problems away costs one promise chain.
   */
  #writeChain: Promise<void> = Promise.resolve();

  write(data: Uint8Array): void {
    if (this.#dead || !this.#hIn || data.length === 0) return;
    // Copied: the caller's buffer may be reused before the write is reached.
    const copy = data.slice();
    this.#writeChain = this.#writeChain.then(() => this.#writeAll(copy)).catch(() => {});
  }

  async #writeAll(data: Uint8Array): Promise<void> {
    const k = this.#k;
    const wrote = new Uint8Array(4);
    const wroteView = new DataView(wrote.buffer);
    const wrotePtr = ptr(wrote);
    let off = 0;
    while (off < data.length && !this.#dead && this.#hIn) {
      const slice = data.subarray(off);
      let ok = 0;
      try {
        ok = await k.WriteFile(this.#hIn, ptr(slice), slice.length, wrotePtr, null);
      } catch { return; }                      // pipe gone; the watcher reports it
      if (!ok) return;
      const n = wroteView.getUint32(0, true);
      if (n === 0) return;                     // no progress: stop rather than spin
      off += n;
    }
  }

  resize(cols: number, rows: number): void {
    if (this.#dead || !this.#hPC) return;
    try { this.#k.ResizePseudoConsole(this.#hPC, packCoord(cols, rows)); } catch { /* ignore */ }
  }

  kill(): void {
    if (this.#dead) { this.#release(); return; }
    const k = this.#k;
    // Closing the job takes the whole tree with it — claude, any shell it
    // started, anything those started. Without a job (SetInformationJobObject
    // can fail on a machine where PROMPIT is already inside someone else's job)
    // only the top process can be reached, which is honest but weaker.
    try {
      if (this.#hJob) { k.CloseHandle(this.#hJob); this.#hJob = null; }
      else if (this.#hProcess) k.TerminateProcess(this.#hProcess, 1);
    } catch { /* already gone */ }
    // #watchExit is what normally reports the exit, and it will fire within
    // milliseconds of the kill above. This is only the backstop for the case
    // where its wait had already returned and nothing is left to notice. A
    // microtask here would ALWAYS win that race and report -1 for a process
    // that exited cleanly, so it deliberately waits. Unref'd: a pending timer
    // must never be the reason the server refuses to shut down.
    if (this.#killTimer === 0) {
      this.#killTimer = setTimeout(() => {
        this.#killTimer = 0;
        if (!this.#exitReported) this.#finish(-1);
      }, 2000);
      try { Deno.unrefTimer(this.#killTimer as unknown as number); } catch { /* older runtime */ }
    }
  }

  #killTimer: number | ReturnType<typeof setTimeout> = 0;

  /**
   * Idempotent.
   *
   * Two handles are deliberately NOT closed here: hOut belongs to the read
   * pump and hProcess to the exit watcher, because each of those is parked
   * inside a Win32 call on its handle and closing it from another thread is
   * undefined behaviour. They close their own on the way out.
   *
   * The pseudo console goes last, and that ordering is the whole point of the
   * method: closing it is what breaks the pipes and so what releases the read
   * pump. It is also documented to block until the attached client detaches,
   * which is why it is the one clean-up call declared nonblocking — on the
   * event loop it would be a frozen server.
   */
  #release(): void {
    const k = this.#k;
    const close = (h: Deno.PointerValue) => { try { if (h) k.CloseHandle(h); } catch { /* ignore */ } };
    if (this.#killTimer !== 0) { clearTimeout(this.#killTimer as number); this.#killTimer = 0; }
    if (this.#hJob) { close(this.#hJob); this.#hJob = null; }
    if (this.#hThread) { close(this.#hThread); this.#hThread = null; }
    if (this.#hIn) { close(this.#hIn); this.#hIn = null; }
    // Only when their owner never started. See the field comments.
    if (!this.#pumpRunning && this.#hOut) { close(this.#hOut); this.#hOut = null; }
    if (!this.#watchRunning && this.#hProcess) { close(this.#hProcess); this.#hProcess = null; }
    if (this.#attrList) {
      try { k.DeleteProcThreadAttributeList(ptr(this.#attrList)); } catch { /* ignore */ }
      this.#attrList = null;
    }
    if (this.#hPC) {
      const h = this.#hPC;
      this.#hPC = null;
      try { k.ClosePseudoConsole(h).catch(() => {}); } catch { /* ignore */ }
    }
    this.#pinned = [];
  }
}

export class Win32PtyBackend implements PtyBackend {
  constructor(private readonly systemRoot: string | null) {}
  unavailable(): string | null { return win32Unavailable(this.systemRoot); }
  spawn(opts: PtySpawnOptions): PtyHandle {
    const why = this.unavailable();
    if (why) throw new Error(why);
    const k = loadKernel32(this.systemRoot);
    if (!k) throw new Error(k32Error ?? "kernel32 unavailable");
    return new Win32Pty(k, opts);
  }
}

/* ================= POSIX pseudo-terminal backend (v12.11) ================= */
/*
 * Linux only, built on what was MEASURED in the operator's Ubuntu 26.04 VM
 * (Deno 2.9.6) before a line of it was written:
 *
 * - The master comes from posix_openpt with O_CLOEXEC, so it never reaches the
 *   child: the child's descriptors were the slave four times and nothing else.
 *   A leaked master would keep the terminal from ever hanging up.
 * - The shell is started by `setsid`, so it leads its own session, and it
 *   opens the slave itself with `<>`. On Linux a session leader that opens a
 *   terminal without O_NOCTTY gets it as its controlling terminal: job control
 *   worked. (macOS wants an explicit TIOCSCTTY, one reason it is not offered.)
 * - The API-key variables are removed by `env -u`, so PROMPIT never reads
 *   their values: a planted one came out empty in the shell.
 * - TIOCSWINSZ on the master resized the shell (33x101, then 40x120).
 * - A read parked on the master PINS it: closing it did not hang the shell up
 *   in 3 s. So nothing here relies on close; the tree is signalled.
 * - errno cannot be read after a nonblocking call: it lives on the worker
 *   thread (it came back as 3 for an EIO). The read loop decides from the
 *   shell's own state instead.
 * - Deno refuses /proc/<pid>/stat and /proc/<pid>/fd even under --allow-read
 *   ("Requires all access"), so the session's members come from `ps -s`.
 * - When a systemd user manager answers, each terminal runs in its own
 *   transient scope, and killing the scope took a process that had left the
 *   session with `setsid`, which is the Job Object's reach on Windows. Without
 *   one, every member of the session is signalled, and a daemon that left the
 *   session escapes. The log line says which, never implied away.
 *
 * When PROMPIT itself exits, the master closes with it and every terminal
 * hangs up, as closing any terminal window does; bash passes the SIGHUP to its
 * jobs. A process started with nohup survives that, where on Windows the job
 * would have ended it; closing its terminal from the panel ends it.
 */

const IS_LINUX = Deno.build.os === "linux";

const LIBC_SYMBOLS = {
  posix_openpt: { parameters: ["i32"], result: "i32" },
  grantpt: { parameters: ["i32"], result: "i32" },
  unlockpt: { parameters: ["i32"], result: "i32" },
  ptsname_r: { parameters: ["i32", "buffer", "usize"], result: "i32" },
  ioctl: { parameters: ["i32", "u64", "buffer"], result: "i32" },
  read: { parameters: ["i32", "buffer", "usize"], result: "isize", nonblocking: true },
  write: { parameters: ["i32", "buffer", "usize"], result: "isize", nonblocking: true },
  close: { parameters: ["i32"], result: "i32" },
} as const;

type Libc = Deno.DynamicLibrary<typeof LIBC_SYMBOLS>["symbols"];

const O_RDWR = 0o2, O_NOCTTY = 0o400, O_CLOEXEC = 0o2000000;
/** asm-generic/ioctls.h: the same number on x86_64 and aarch64, the only two
 *  architectures this is offered on. */
const TIOCSWINSZ = 0x5414;
/** How long a SIGHUP'd tree gets before SIGKILL: time for a CLI to save. */
const POSIX_KILL_GRACE_MS = 1500;
/** No session sweep later than this after the shell exits. See #signalTree. */
const SWEEP_AFTER_EXIT_MS = 10_000;

let libc: Libc | null = null;
let libcError: string | null = null;

function loadLibc(): Libc | null {
  if (libc) return libc;
  if (libcError) return null;
  // Ask first, as on Windows: under --no-prompt an ungranted dlopen is a throw.
  let granted = false;
  try { granted = Deno.permissions.querySync({ name: "ffi" }).state === "granted"; } catch { granted = false; }
  if (!granted) {
    libcError = "The terminal needs PROMPIT started with --allow-ffi, as prompit.sh does. " +
      "FFI is used only by prompit_pty.ts, and every sandboxed child still runs with --deny-ffi.";
    return null;
  }
  try {
    libc = Deno.dlopen("libc.so.6", LIBC_SYMBOLS).symbols;
    return libc;
  } catch (e) {
    libcError = "PROMPIT could not open the C library (libc.so.6) for the terminal: " +
      (e instanceof Error ? e.message : String(e)) + ". The terminal needs a glibc-based Linux.";
    return null;
  }
}

/** A system program by ABSOLUTE path, or null. Never a bare name: the
 *  terminal's working directory is a project folder a model writes to, and a
 *  PATH with an empty or relative entry would search it. */
export function systemTool(name: string, dirs: string[] = ["/usr/bin", "/bin"]): string | null {
  for (const d of dirs) {
    const p = `${d}/${name}`;
    try {
      const s = Deno.statSync(p);
      if (s.isFile && ((s.mode ?? 0) & 0o111) !== 0) return p;
    } catch { /* not here */ }
  }
  return null;
}

/** The reason the POSIX backend cannot run here, or null. */
export function posixUnavailable(): string | null {
  if (!IS_LINUX) {
    return "The terminal runs on Windows and Linux; this build of PROMPIT is running on " +
      Deno.build.os + ", where it is not built yet.";
  }
  if (Deno.build.arch !== "x86_64" && Deno.build.arch !== "aarch64") {
    return "The terminal needs 64-bit x86 or ARM Linux; this one is " + Deno.build.arch + ".";
  }
  for (const t of ["setsid", "env", "sh"]) {
    if (!systemTool(t)) return `The terminal needs \`${t}\` in /usr/bin or /bin, and this system has none.`;
  }
  if (!loadLibc()) return libcError;
  return null;
}

/**
 * What `/bin/sh -c` runs. `$0` is the shell to start (empty: the operator's own
 * $SHELL, else /bin/sh), `$1` the terminal device, `$2` the absolute `env`, and
 * the rest `-u NAME` pairs. The shell opens the device itself, which is what
 * makes it the controlling terminal. `-l -i` is a login shell, so the PATH the
 * operator's own terminal has (npm's global bin, ~/.local/bin) is there too.
 */
export const POSIX_TERM_SCRIPT =
  'sh_="${0:-${SHELL:-/bin/sh}}"; tty_="$1"; env_="$2"; shift 2; exec "$env_" "$@" "$sh_" -l -i <>"$tty_" >&0 2>&0';

/** Set for the shell on top of what it inherits: what the panel is. */
export const POSIX_TERM_ENV = { TERM: "xterm-256color", COLORTERM: "truecolor" };

const POSIX_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The whole command, pure so a test can read it: [program, ...args]. */
export function posixTermArgv(o: {
  setsid: string; env: string; sh: string; tty: string; shell: string; strip: string[];
  scope: { run: string; unit: string } | null;
}): string[] {
  const unset: string[] = [];
  for (const n of o.strip) {
    if (!POSIX_ENV_NAME.test(n)) throw new Error(`not a variable name: ${JSON.stringify(n)}`);
    unset.push("-u", n);
  }
  const inner = [o.setsid, o.sh, "-c", POSIX_TERM_SCRIPT, o.shell, o.tty, o.env, ...unset];
  return o.scope
    ? [o.scope.run, "--user", "--scope", "--quiet", "--collect", `--unit=${o.scope.unit}`, "--", ...inner]
    : inner;
}

/** `ps -o pid= -s <sid>` output as pids. Never 0 or 1. */
export function parsePids(text: string): number[] {
  return text.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number).filter((n) => n > 1);
}

/** Bare line feeds as the terminal wants them, for text that did not come
 *  through the pseudo terminal's own line discipline. */
export function crlf(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) out.push(0x0d);
    out.push(bytes[i]);
  }
  return Uint8Array.from(out);
}

interface PosixTools {
  setsid: string; env: string; sh: string; ps: string | null;
  scope: { run: string; ctl: string } | null;
}

class PosixPty implements PtyHandle {
  #l: Libc;
  #tools: PosixTools;
  #fd = -1;
  #pid = 0;
  #unit: string | null = null;
  #dead = false;
  #exitReported = false;
  #shellExited = false;
  #exitedAt = 0;
  /** While true the read pump owns the master and closes it; nothing else may. */
  #pumpRunning = false;
  #reaping = false;
  #onExit: (code: number) => void;
  #writeChain: Promise<void> = Promise.resolve();
  #escalate: number | ReturnType<typeof setTimeout> = 0;
  #killTimer: number | ReturnType<typeof setTimeout> = 0;

  constructor(l: Libc, opts: PtySpawnOptions, tools: PosixTools) {
    this.#l = l;
    this.#tools = tools;
    this.#onExit = opts.onExit;
    try {
      this.#start(opts);
    } catch (e) {
      this.#dead = true;
      this.#release();
      throw e;
    }
  }

  get alive(): boolean { return !this.#dead; }

  #start(opts: PtySpawnOptions): void {
    const l = this.#l;
    const fd = l.posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) throw new Error("no pseudo terminal could be opened (posix_openpt failed)");
    this.#fd = fd;
    if (l.grantpt(fd) !== 0 || l.unlockpt(fd) !== 0) throw new Error("the pseudo terminal could not be unlocked (grantpt or unlockpt failed)");
    const name = new Uint8Array(128);
    if (l.ptsname_r(fd, name, BigInt(name.length)) !== 0) throw new Error("the pseudo terminal has no name (ptsname_r failed)");
    const end = name.indexOf(0);
    const tty = new TextDecoder().decode(name.subarray(0, end < 0 ? name.length : end));
    // Checked, not trusted: it goes to the shell as the file to open.
    if (!/^\/dev\/pts\/\d+$/.test(tty)) throw new Error(`unexpected terminal device ${JSON.stringify(tty)}`);
    this.#setSize(opts.cols, opts.rows);

    const t = this.#tools;
    this.#unit = t.scope ? `prompit-term-${crypto.randomUUID()}` : null;
    const argv = posixTermArgv({
      setsid: t.setsid, env: t.env, sh: t.sh, tty, shell: opts.file, strip: opts.stripEnv,
      scope: t.scope && this.#unit ? { run: t.scope.run, unit: this.#unit } : null,
    });
    // No wall clock, like the interactive shell: a terminal lives until it is
    // closed. stdout is the terminal once the shell has it; stderr is piped
    // only for what fails BEFORE that (see #drainStderr).
    const child = new Deno.Command(argv[0], {
      args: argv.slice(1), cwd: opts.cwd, env: POSIX_TERM_ENV,
      stdin: "null", stdout: "null", stderr: "piped",
    }).spawn();
    this.#pid = child.pid;
    // From here the pump owns the master. Set before the call: its first await
    // can yield straight back into a kill().
    this.#pumpRunning = true;
    this.#pump(opts.onData);
    this.#drainStderr(child.stderr, opts.onData);
    this.#watch(child);
  }

  /** One read parked at a time, on Deno's blocking-call pool, so the event
   *  loop keeps serving the UI. OWNS the master and closes it on the way out,
   *  after any write already in flight has finished with it. */
  async #pump(onData: (c: Uint8Array) => void): Promise<void> {
    const l = this.#l;
    const fd = this.#fd;
    const buf = new Uint8Array(65536);
    try {
      for (;;) {
        let n = -1;
        try { n = Number(await l.read(fd, buf, BigInt(buf.length))); } catch { break; }
        if (n > 0) {
          // slice(), not subarray(): the buffer is reused on the next pass.
          try { onData(buf.slice(0, n)); } catch { /* a consumer fault is not ours */ }
          continue;
        }
        // 0 or -1, and errno is out of reach (see the banner). With the shell
        // gone, the device's last copy has closed and this is the end (EIO).
        // With it alive, a -1 is a signal landing on the worker thread: wait
        // briefly rather than spin, and read again.
        if (this.#shellExited) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      this.#fd = -1;
      await this.#writeChain.catch(() => {});
      this.#pumpRunning = false;
      try { l.close(fd); } catch { /* ignore */ }
    }
  }

  /** What went wrong BEFORE the shell took the terminal (systemd-run, setsid,
   *  env, a $SHELL that is not there) arrives here, not on the terminal. It is
   *  shown in the panel, capped, so a start that fails is never a blank panel. */
  async #drainStderr(s: ReadableStream<Uint8Array>, onData: (c: Uint8Array) => void): Promise<void> {
    let left = 8192;
    try {
      for await (const chunk of s) {
        if (left <= 0) continue;                // keep draining so the child never blocks
        const c = chunk.subarray(0, left);
        left -= c.length;
        try { onData(crlf(c)); } catch { /* consumer fault */ }
      }
    } catch { /* closed */ }
  }

  async #watch(child: Deno.ChildProcess): Promise<void> {
    let code = -1;
    try { code = (await child.status).code; } catch { /* leave it at -1 */ }
    this.#shellExited = true;
    this.#exitedAt = Date.now();
    this.#finish(code);
  }

  #finish(code: number): void {
    if (this.#exitReported) return;
    this.#exitReported = true;
    this.#dead = true;
    this.#release();
    try { this.#onExit(code); } catch { /* consumer fault */ }
  }

  /** Queued and drained one at a time, as on Windows: a write may take fewer
   *  bytes than it was given, and two in flight could reorder keystrokes. */
  write(data: Uint8Array): void {
    if (this.#dead || this.#fd < 0 || data.length === 0) return;
    const copy = data.slice();
    this.#writeChain = this.#writeChain.then(() => this.#writeAll(copy)).catch(() => {});
  }

  async #writeAll(data: Uint8Array): Promise<void> {
    let off = 0;
    while (off < data.length && !this.#dead && this.#fd >= 0) {
      const slice = data.subarray(off);
      let n = -1;
      try { n = Number(await this.#l.write(this.#fd, slice, BigInt(slice.length))); } catch { return; }
      if (n <= 0) return;                        // no progress: stop rather than spin
      off += n;
    }
  }

  resize(cols: number, rows: number): void {
    if (this.#dead || this.#fd < 0) return;
    this.#setSize(cols, rows);
  }

  #setSize(cols: number, rows: number): void {
    // struct winsize { unsigned short ws_row, ws_col, ws_xpixel, ws_ypixel; }
    const ws = new Uint16Array([clampRows(rows), clampCols(cols), 0, 0]);
    try { this.#l.ioctl(this.#fd, BigInt(TIOCSWINSZ), new Uint8Array(ws.buffer)); } catch { /* ignore */ }
  }

  kill(): void {
    if (this.#dead) { this.#release(); return; }
    // SIGHUP first: what a closing terminal sends, so a CLI can save its state.
    this.#signalTree("SIGHUP");
    this.#reapLater();
    // The backstop for an exit nobody reports. Unref'd: a pending timer must
    // never be what keeps the server from shutting down.
    if (this.#killTimer === 0) {
      this.#killTimer = setTimeout(() => {
        this.#killTimer = 0;
        if (!this.#exitReported) this.#finish(-1);
      }, POSIX_KILL_GRACE_MS * 2);
      try { Deno.unrefTimer(this.#killTimer as unknown as number); } catch { /* older runtime */ }
    }
  }

  /** SIGKILL for whatever is left, after the grace. Once. */
  #reapLater(): void {
    if (this.#reaping || this.#pid <= 0) return;
    this.#reaping = true;
    this.#escalate = setTimeout(() => { this.#escalate = 0; this.#signalTree("SIGKILL"); }, POSIX_KILL_GRACE_MS);
    try { Deno.unrefTimer(this.#escalate as unknown as number); } catch { /* older runtime */ }
  }

  /**
   * `sig` to everything this terminal started: the shell first, directly, while
   * it is known to be alive; then its scope (systemd) or every member of its
   * session (`ps`). The session id is the shell's pid, and the kernel does not
   * reuse a pid while any process still carries it as a session id. The window
   * after the last member is gone is closed by never sweeping more than
   * SWEEP_AFTER_EXIT_MS after the shell exited.
   */
  #signalTree(sig: "SIGHUP" | "SIGKILL"): void {
    const pid = this.#pid;
    if (pid <= 0) return;
    if (!this.#shellExited) { try { Deno.kill(pid, sig); } catch { /* already gone */ } }
    const t = this.#tools;
    if (this.#unit && t.scope) {
      new Deno.Command(t.scope.ctl, {
        args: ["--user", "kill", `--signal=${sig}`, `${this.#unit}.scope`],
        stdin: "null", stdout: "null", stderr: "null", signal: AbortSignal.timeout(5000),
      }).output().catch(() => {});
      return;
    }
    if (!t.ps || (this.#shellExited && Date.now() - this.#exitedAt > SWEEP_AFTER_EXIT_MS)) return;
    new Deno.Command(t.ps, {
      args: ["-o", "pid=", "-s", String(pid)],
      stdin: "null", stdout: "piped", stderr: "null", signal: AbortSignal.timeout(5000),
    }).output().then((r) => {
      for (const p of parsePids(new TextDecoder().decode(r.stdout.subarray(0, 65536)))) {
        try { Deno.kill(p, sig); } catch { /* gone */ }
      }
    }).catch(() => {});
  }

  /** Idempotent. What the shell left running goes with it after the grace, as
   *  the job closing does on Windows. The master is the pump's to close. */
  #release(): void {
    if (this.#killTimer !== 0) { clearTimeout(this.#killTimer as number); this.#killTimer = 0; }
    this.#reapLater();
    if (!this.#pumpRunning && this.#fd >= 0) {
      try { this.#l.close(this.#fd); } catch { /* ignore */ }
      this.#fd = -1;
    }
  }
}

export class PosixPtyBackend implements PtyBackend {
  #checking: Promise<void> | null = null;
  #scope: { run: string; ctl: string } | null = null;
  #scopeWhy = "not checked";

  unavailable(): string | null { return posixUnavailable(); }

  /** Can a systemd user scope hold each terminal's tree? Asked once, by
   *  running one: a unit that exits at once and is collected. v12.75 (review V9): every caller waits for that one probe.
   *  A flag was set before it answered, so a second terminal opened meanwhile started at once, with no scope. */
  prepare(): Promise<void> {
    return this.#checking ??= this.#probe();
  }

  async #probe(): Promise<void> {
    const run = systemTool("systemd-run"), ctl = systemTool("systemctl"), ok = systemTool("true");
    if (!run || !ctl || !ok) { this.#scopeWhy = "no systemd here"; return; }
    try {
      const r = await new Deno.Command(run, {
        args: ["--user", "--scope", "--quiet", "--collect", `--unit=prompit-term-check-${crypto.randomUUID()}`, "--", ok],
        stdin: "null", stdout: "null", stderr: "piped", signal: AbortSignal.timeout(5000),
      }).output();
      if (r.success) { this.#scope = { run, ctl }; return; }
      this.#scopeWhy = "systemd-run --user refused: " +
        new TextDecoder().decode(r.stderr.subarray(0, 300)).trim().split("\n")[0];
    } catch (e) {
      this.#scopeWhy = "systemd-run --user did not answer: " + (e instanceof Error ? e.message : String(e));
    }
  }

  cleanup(): string {
    return this.#scope
      ? "in its own systemd user scope; closing it ends everything it started"
      : `every process in its session is ended on close (${this.#scopeWhy}); a daemon that leaves the session with setsid escapes`;
  }

  spawn(opts: PtySpawnOptions): PtyHandle {
    const why = this.unavailable();
    if (why) throw new Error(why);
    const l = loadLibc();
    if (!l) throw new Error(libcError ?? "libc unavailable");
    return new PosixPty(l, opts, {
      setsid: systemTool("setsid")!, env: systemTool("env")!, sh: systemTool("sh")!,
      ps: systemTool("ps"), scope: this.#scope,
    });
  }
}

/** Read one environment variable through kernel32 rather than Deno.env, so the
 *  terminal does not force --allow-env on the whole server. Returns null when
 *  the variable is unset or FFI is not available. */
/* ------------------------- the sandbox's second wall -------------------------
 *
 * A Windows Job Object around a sandboxed child. The Deno permission flags are
 * the first wall and they say nothing about MEMORY: --max-old-space-size bounds
 * V8's heap and ignores ArrayBuffer/TypedArray storage entirely (verified, and
 * pinned by a test in prompit_test.ts). A job's memory limit is counted by the
 * kernel on commit charge, which is every byte the process asks for, whatever
 * V8 thinks of it. ActiveProcessLimit = 1 is the same idea for --deny-run: a
 * bypass of the runtime's check still cannot create a process, because the
 * job refuses it. KILL_ON_JOB_CLOSE means releasing the lease takes any
 * straggler with it.
 *
 * FFI stays in THIS file, which is the invariant: prompit_server.ts calls a
 * function, never a symbol.
 *
 * The honest window: Deno.Command hands back a pid after the child is already
 * running, so there are some milliseconds between spawn and assignment. In
 * them the child is the Deno binary booting, and model code has not started;
 * CREATE_SUSPENDED would close it and would mean spawning through this file's
 * own CreateProcessW instead of Deno.Command. Said here rather than implied
 * away.
 */
export interface JobLimits {
  /** Commit charge for the whole job, in bytes. */
  memoryBytes: number;
  /** How many processes the job may hold at once; 1 means "this one". */
  activeProcesses: number;
}

export type JobLease =
  | { ok: true; release: () => void }
  | { ok: false; error: string };

/** This machine's physical RAM in MiB (v12.16), through kernel32's
 *  GlobalMemoryStatusEx: MEMORYSTATUSEX is 64 bytes, dwLength at 0 must be set to
 *  64, ullTotalPhys is the u64 at 8. Null off Windows or without FFI. */
export function totalPhysicalMib(systemRoot: string | null): number | null {
  return memoryStatusMib(systemRoot, 8);
}

/** The video fix map (F14): this machine's RAM plus page file in MiB, the same call's ullTotalPageFile (the u64 at 24):
 *  "the current committed memory limit for the system or the current process, whichever is smaller" (Microsoft's
 *  MEMORYSTATUSEX page). Null off Windows or without FFI. */
export function commitLimitMib(systemRoot: string | null): number | null {
  return memoryStatusMib(systemRoot, 24);
}

function memoryStatusMib(systemRoot: string | null, at: 8 | 24): number | null {
  if (!IS_WINDOWS) return null;
  const k = loadKernel32(systemRoot);
  if (!k) return null;
  const buf = new Uint8Array(64);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 64, true);
  if (!k.GlobalMemoryStatusEx(buf)) return null;
  const mib = Math.floor(Number(view.getBigUint64(at, true)) / (1024 * 1024));
  return mib > 0 ? mib : null;
}

export function jobsUnavailable(systemRoot: string | null): string | null {
  if (!IS_WINDOWS) return "job objects are a Windows feature; this PROMPIT is on " + Deno.build.os;
  if (Deno.build.arch !== "x86_64" && Deno.build.arch !== "aarch64") return "job objects need a 64-bit Deno";
  const k = loadKernel32(systemRoot);
  if (!k) return k32Error;
  return null;
}

/** Put an already-running process into a fresh, limited job. Returns the
 *  lease to release when the process is done; releasing kills whatever is
 *  still inside. Never throws: a sandbox that cannot get its second wall
 *  still has its first, and the caller decides what to say about it. */
/** A fresh limited job with `hProc` inside it, or the failing call's name.
 *  Shared by confineProcess (a running pid) and spawnRestricted (a child
 *  still suspended, which is the version with no window at all). */
function makeJobFor(k: Kernel32, hProc: Deno.PointerValue, limits: JobLimits): { hJob: Deno.PointerValue } | { error: string } {
  const fail = (what: string) => ({ error: `${what} failed (Win32 error ${k.GetLastError()})` });
  const hJob = k.CreateJobObjectW(null, null);
  if (hJob === null) return fail("CreateJobObjectW");
  const info = new Uint8Array(SIZEOF_JOBOBJECT_EXTENDED_LIMIT_INFORMATION);
  const dv = new DataView(info.buffer);
  // memoryBytes 0 means "no memory ceiling": the engine's job (v11.14) wants
  // the tree-kill and the process limit without a cap a 27B model would hit.
  const capMemory = limits.memoryBytes > 0;
  dv.setUint32(OFF_JOB_LIMIT_FLAGS,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | (capMemory ? JOB_OBJECT_LIMIT_JOB_MEMORY : 0), true);
  dv.setUint32(OFF_JOB_ACTIVE_PROCESS_LIMIT, Math.max(1, Math.floor(limits.activeProcesses)), true);
  if (capMemory) dv.setBigUint64(OFF_JOB_MEMORY_LIMIT, BigInt(Math.floor(limits.memoryBytes)), true);
  if (!k.SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr(info), info.length)) {
    const r = fail("SetInformationJobObject");
    k.CloseHandle(hJob);
    return r;
  }
  if (!k.AssignProcessToJobObject(hJob, hProc)) {
    const r = fail("AssignProcessToJobObject");
    k.CloseHandle(hJob);
    return r;
  }
  return { hJob };
}

export function confineProcess(pid: number, limits: JobLimits, systemRoot: string | null): JobLease {
  const why = jobsUnavailable(systemRoot);
  if (why) return { ok: false, error: why };
  const k = loadKernel32(systemRoot)!;
  const hProc = k.OpenProcess(PROCESS_SET_QUOTA_AND_TERMINATE, 0, pid >>> 0);
  if (hProc === null) return { ok: false, error: `OpenProcess failed (Win32 error ${k.GetLastError()})` };
  const made = makeJobFor(k, hProc, limits);
  k.CloseHandle(hProc);
  if ("error" in made) return { ok: false, error: made.error };
  const hJob = made.hJob;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      try { k.CloseHandle(hJob); } catch { /* the handle is all we hold */ }
    },
  };
}

/* ------------------------- the restricted child -----------------------------
 *
 * The third wall (v11.15), and the one with a different bug class from both
 * others. A child spawned here runs under a RESTRICTED token derived from
 * this process's own — LUA (no admin), no privileges — and labelled LOW
 * integrity. Windows' mandatory integrity control then refuses it every
 * write, delete or rename of an object labelled Medium or above, which is
 * everything the operator owns, whatever the process's permissions say. A
 * `deno --allow-all` under this token measured: reads a Medium file, cannot
 * write, create beside, or delete it (os error 5 from the kernel), CAN write
 * a folder PROMPIT labelled Low, transpiles TypeScript with DENO_DIR inside
 * that folder, and cannot spawn (the job). No ACL on any operator file is
 * touched: PROMPIT labels its OWN scratch folder Low and points the child's
 * temp and cache there.
 *
 * Who gets it: the two children that execute MODEL code — the `sandbox` verb
 * and the page checker. The write worker runs PROMPIT's code with
 * --allow-write=<root> and stays Medium; a Low worker could not write the
 * project, which is its job.
 *
 * CreateProcessAsUserW without SeAssignPrimaryToken: allowed by Windows when
 * the token is a restricted version of the caller's own, which this is.
 * CREATE_SUSPENDED: the job is assigned before the first instruction runs,
 * which closes the millisecond window confineProcess has to live with.
 */
export interface RestrictedSpawn {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Wire a stdin pipe the caller writes; false closes it at once (EOF). */
  stdin: boolean;
  limits: JobLimits;
}

export interface RestrictedChild {
  pid: number;
  stdin: WritableStream<Uint8Array> | null;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  status: Promise<{ code: number }>;
  kill(): void;
}

function loadAdvapi32(systemRoot: string | null): Advapi32 | null {
  if (adv) return adv;
  if (advError) return null;
  const tried: string[] = [];
  for (const path of kernel32Candidates(systemRoot).map((p) => p.replace(/kernel32\.dll$/i, "advapi32.dll"))) {
    let granted = false;
    try { granted = Deno.permissions.querySync({ name: "ffi", path }).state === "granted"; } catch { granted = false; }
    if (!granted) { tried.push(`${path} (not allowed)`); continue; }
    try { adv = Deno.dlopen(path, ADVAPI32_SYMBOLS).symbols; return adv; }
    catch (e) { tried.push(`${path} (${e instanceof Error ? e.message : String(e)})`); }
  }
  advError = "PROMPIT could not open advapi32 for the restricted child. Tried: " + tried.join("; ");
  return null;
}

export function restrictedUnavailable(systemRoot: string | null): string | null {
  const why = jobsUnavailable(systemRoot);
  if (why) return why;
  if (!loadAdvapi32(systemRoot)) return advError;
  return null;
}

/** One restricted Low token per process, made on first use and kept: it is
 *  derived from this process's own and never changes. */
let lowToken: Deno.PointerValue = null;
function restrictedToken(k: Kernel32, a: Advapi32): Deno.PointerValue {
  if (lowToken) return lowToken;
  const fail = (what: string): never => { throw new Error(`${what} failed (Win32 error ${k.GetLastError()})`); };
  const hTok = new Uint8Array(8);
  if (!a.OpenProcessToken(k.GetCurrentProcess(), TOKEN_ACCESS_FOR_RESTRICT, ptr(hTok))) fail("OpenProcessToken");
  const hRestricted = new Uint8Array(8);
  const made = a.CreateRestrictedToken(handleFrom(hTok), DISABLE_MAX_PRIVILEGE | LUA_TOKEN, 0, null, 0, null, 0, null, ptr(hRestricted));
  k.CloseHandle(handleFrom(hTok));
  if (!made) fail("CreateRestrictedToken");
  const sidOut = new Uint8Array(8);
  const sidStr = wide(LOW_INTEGRITY_SID);
  if (!a.ConvertStringSidToSidW(ptr(sidStr), ptr(sidOut))) { k.CloseHandle(handleFrom(hRestricted)); fail("ConvertStringSidToSidW"); }
  const label = new Uint8Array(SIZEOF_TOKEN_MANDATORY_LABEL);
  new DataView(label.buffer).setBigUint64(0, new DataView(sidOut.buffer).getBigUint64(0, true), true);
  new DataView(label.buffer).setUint32(8, SE_GROUP_INTEGRITY, true);
  const set = a.SetTokenInformation(handleFrom(hRestricted), TokenIntegrityLevel, ptr(label), label.length);
  k.LocalFree(handleFrom(sidOut));
  if (!set) { k.CloseHandle(handleFrom(hRestricted)); fail("SetTokenInformation(TokenIntegrityLevel)"); }
  lowToken = handleFrom(hRestricted);
  return lowToken;
}

export function spawnRestricted(o: RestrictedSpawn, systemRoot: string | null): RestrictedChild {
  const why = restrictedUnavailable(systemRoot);
  if (why) throw new Error(why);
  const k = loadKernel32(systemRoot)!;
  const a = loadAdvapi32(systemRoot)!;
  const fail = (what: string): never => { throw new Error(`${what} failed (Win32 error ${k.GetLastError()})`); };
  const token = restrictedToken(k, a);

  // Three pipes, child ends inheritable, our ends not.
  const sa = new Uint8Array(SIZEOF_SECURITY_ATTRIBUTES);
  new DataView(sa.buffer).setUint32(0, SIZEOF_SECURITY_ATTRIBUTES, true);
  new DataView(sa.buffer).setInt32(16, 1, true);
  const mk = (what: string) => {
    const r = new Uint8Array(8), w = new Uint8Array(8);
    if (!k.CreatePipe(ptr(r), ptr(w), ptr(sa), 0)) fail(`CreatePipe (${what})`);
    return { r: handleFrom(r), w: handleFrom(w), rBuf: r, wBuf: w };
  };
  const out = mk("stdout"), err = mk("stderr"), inp = mk("stdin");
  k.SetHandleInformation(out.r, HANDLE_FLAG_INHERIT, 0);
  k.SetHandleInformation(err.r, HANDLE_FLAG_INHERIT, 0);
  k.SetHandleInformation(inp.w, HANDLE_FLAG_INHERIT, 0);

  const si = new Uint8Array(SIZEOF_STARTUPINFOW);
  const sv = new DataView(si.buffer);
  sv.setUint32(OFF_SI_CB, SIZEOF_STARTUPINFOW, true);
  sv.setUint32(OFF_SI_FLAGS, STARTF_USESTDHANDLES, true);
  sv.setBigUint64(OFF_SI_STDIN, new DataView(inp.rBuf.buffer).getBigUint64(0, true), true);
  sv.setBigUint64(OFF_SI_STDOUT, new DataView(out.wBuf.buffer).getBigUint64(0, true), true);
  sv.setBigUint64(OFF_SI_STDERR, new DataView(err.wBuf.buffer).getBigUint64(0, true), true);
  const pi = new Uint8Array(SIZEOF_PROCESS_INFORMATION);
  const env = joinEnvBlock(Object.entries(o.env).map(([n, v]) => `${n}=${v}`));
  const cmd = wide(buildCommandLine(o.file, o.args));
  const cwd = wide(o.cwd);
  const closeAll = () => { for (const h of [out.r, out.w, err.r, err.w, inp.r, inp.w]) try { k.CloseHandle(h); } catch { /* */ } };
  const ok = a.CreateProcessAsUserW(
    token, null, ptr(cmd), null, null, 1,
    CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
    ptr(env), ptr(cwd), ptr(si), ptr(pi),
  );
  if (!ok) { const code = k.GetLastError(); closeAll(); throw new Error(`CreateProcessAsUserW failed (Win32 error ${code})`); }
  const hProc = handleFrom(pi, 0), hThread = handleFrom(pi, 8);
  const pid = new DataView(pi.buffer).getUint32(16, true);
  // The child's ends are its now; ours must go, or EOF never arrives.
  k.CloseHandle(out.w); k.CloseHandle(err.w); k.CloseHandle(inp.r);

  // The job, while nothing has run yet.
  const made = makeJobFor(k, hProc, o.limits);
  if ("error" in made) {
    k.TerminateProcess(hProc, 1);
    k.CloseHandle(hThread); k.CloseHandle(hProc); k.CloseHandle(out.r); k.CloseHandle(err.r); k.CloseHandle(inp.w);
    throw new Error(`the child could not be confined: ${made.error}`);
  }
  let hJob: Deno.PointerValue = made.hJob;
  k.ResumeThread(hThread);
  k.CloseHandle(hThread);

  // Each handle has exactly one closer: whoever is blocked on it.
  const pump = (h: Deno.PointerValue): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({
    async start(ctl) {
      const buf = new Uint8Array(65536), got = new Uint8Array(4);
      const bufPtr = ptr(buf), gotPtr = ptr(got);
      const gv = new DataView(got.buffer);
      try {
        for (;;) {
          let r = 0;
          try { r = await k.ReadFile(h, bufPtr, buf.length, gotPtr, null); } catch { break; }
          if (!r) break;
          const n = gv.getUint32(0, true);
          if (n === 0) break;
          ctl.enqueue(buf.slice(0, n));
        }
      } finally {
        try { k.CloseHandle(h); } catch { /* */ }
        try { ctl.close(); } catch { /* already */ }
      }
    },
  });
  const stdout = pump(out.r);
  const stderr = pump(err.r);

  let stdinClosed = false;
  const closeStdin = () => { if (!stdinClosed) { stdinClosed = true; try { k.CloseHandle(inp.w); } catch { /* */ } } };
  let stdin: WritableStream<Uint8Array> | null = null;
  if (o.stdin) {
    const wrote = new Uint8Array(4), wv = new DataView(wrote.buffer), wp = ptr(wrote);
    stdin = new WritableStream<Uint8Array>({
      async write(chunk) {
        let off = 0;
        while (off < chunk.length && !stdinClosed) {
          const slice = chunk.subarray(off);
          let r = 0;
          try { r = await k.WriteFile(inp.w, ptr(slice), slice.length, wp, null); } catch { return; }
          if (!r) return;
          const n = wv.getUint32(0, true);
          if (n === 0) return;
          off += n;
        }
      },
      close() { closeStdin(); },
      abort() { closeStdin(); },
    });
  } else closeStdin();

  const status = (async () => {
    try { await k.WaitForSingleObject(hProc, INFINITE); } catch { /* closing */ }
    let code = -1;
    try {
      const c = new Uint8Array(4);
      if (k.GetExitCodeProcess(hProc, ptr(c))) code = new DataView(c.buffer).getUint32(0, true) | 0;
    } catch { /* -1 */ }
    try { k.CloseHandle(hProc); } catch { /* */ }
    // The job outlives the process only until here; releasing it is what
    // takes any straggler down.
    if (hJob) { try { k.CloseHandle(hJob); } catch { /* */ } hJob = null; }
    closeStdin();
    return { code };
  })();

  return {
    pid, stdin, stdout, stderr, status,
    kill() {
      // KILL_ON_JOB_CLOSE takes the whole tree; the status waiter then reports.
      if (hJob) { try { k.CloseHandle(hJob); } catch { /* */ } hJob = null; }
    },
  };
}

export function win32EnvVar(name: string, systemRoot: string | null): string | null {
  const k = loadKernel32(systemRoot);
  if (!k) return null;
  const nameW = wide(name);
  const first = Number(k.GetEnvironmentVariableW(ptr(nameW), null, 0));
  if (first === 0) return null;                // unset
  const buf = new Uint16Array(first);
  const n = Number(k.GetEnvironmentVariableW(ptr(nameW), ptr(buf), first));
  if (n === 0 || n >= first) return null;      // vanished or grew between calls
  return decodeWide(buf.subarray(0, n));
}
