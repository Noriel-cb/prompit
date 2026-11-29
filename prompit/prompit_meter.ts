// prompit_meter.ts
// The Resources tab's readings: power draw, memory, GPU load and temperature, clocks, and on the Steam Deck the energy
// the last task used. Read from what the machine already has (sysfs and /proc by cat, nvidia-smi, Windows performance
// counters): no dependency, no download, nothing leaves the machine.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

/* ---- what is measured, and what is not ----
 *
 * No machine here reads power at the wall. Every power figure carries its COVERAGE, and a figure that cannot be read
 * is null ("not read" on the page), never a guess:
 *   - battery discharging (Linux): voltage x current of the battery, the WHOLE DEVICE, screen included.
 *   - AMD (Linux, amdgpu hwmon power1_average, microwatts): the chip. On an APU such as the Deck's that includes the
 *     CPU cores (the kernel's own note), so it is labelled APU, and nothing is added to it.
 *   - NVIDIA (nvidia-smi): the card. power.draw.average exists on Ampere and newer; older cards give the instant
 *     figure. NVIDIA states about +/-5%.
 *   - CPU on Linux: NOT READ. The RAPL counters are root-only since CVE-2020-8694 and PROMPIT does not run as root.
 *   - CPU on Windows: \Energy Meter(RAPL_Package<N>_PKG)\Power, which intelppm.sys publishes on Intel CPUs. Its unit
 *     (milliwatts) rests on one source and was never checked on a machine, so a value outside 0.3 to 1000 W is
 *     dropped: a wrong unit then reads "not read", not a wrong number. AMD CPUs have no such counter.
 *   - Windows counters are asked for by their English names, as readGpuProcessMemory does; on a Windows in another
 *     language they are not found and read "not read".
 *
 * Sampling runs only while a page has the Resources tab open (each POST /api/meter renews a short lease) or, on the
 * Deck, while a task runs. Every child gets no stdin, the blanked engine environment, a capped output and an abort
 * signal, and every path given to cat is built here from constants. */

import { IS_WIN, isFile } from "./prompit_core.ts";
import { json } from "./prompit_wire.ts";
import { windowsTool, WINDOWS_PROGRAMS, nvidiaSmiProgram } from "./prompit_secrets.ts";
import { ENGINE_ENV_BLANKS, SHARED_VRAM_MAX_BYTES, DRM_CARDS_READ, parseDrmMemInfo, type DrmMemInfo, TTM_PAGES_LIMIT_FILE, parseTtmPagesLimit, isNvidiaVendor, readMachineRamMib, confineEngine } from "./prompit_engine.ts";

const IS_LINUX = Deno.build.os === "linux";
export const METER_TICK_MS = 1000;
/** A page asks once a second; five missed asks and the sampler stops. */
export const METER_LEASE_MS = 5000;
/** A reading older than this is taken again before it is served, and a stream's line older than this is not used. */
export const METER_FRESH_MS = 2500;
/** A sample stands in the graph until the next one, unless that is further away than this: then it is a gap. */
export const METER_HOLD_MS = 2500;
/** A task's energy is not summed across a hole in the samples longer than this. */
export const METER_TASK_GAP_MS = 5000;
export const METER_SLOTS = 60;

const round2 = (v: number): number => Math.round(v * 100) / 100;
/** A number within (lo, hi], or null. */
const within = (v: number | null | undefined, lo: number, hi: number): number | null => typeof v === "number" && Number.isFinite(v) && v > lo && v <= hi ? v : null;

/* ---- Linux: one cat a second ---- */

export type TickKey = "chipPower" | "chipTemp" | "chipFreq" | "chipMemFreq" | "busy" | "vramUsed" | "gttUsed" | "batStatus" | "batPower" | "batVolt" | "batCurr" | "acOnline";
export interface TickFile { key: TickKey; path: string }
export interface LinuxTick {
  /** False when the sysfs lines were not exactly the files asked for: none of `n` or `batStatus` is then set. */
  sysOk: boolean; n: Partial<Record<TickKey, number>>; batStatus: string | null;
  memTotalKb: number | null; memAvailKb: number | null; cachedKb: number | null; cpuMhz: number | null;
}

/** Pure: cat's output for the probed one-line sysfs files (in `keys` order), then /proc/meminfo, then /proc/cpuinfo.
 *  The sysfs part counts only when it has exactly one well-formed line per file: cat skips a file it cannot read, and
 *  a short list would put every later number under the wrong name. Memory and the CPU clock (the mean of every core's
 *  "cpu MHz") are read on their own. */
export function parseLinuxTick(text: string, keys: TickKey[]): LinuxTick {
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex((l) => l.startsWith("MemTotal:"));
  const head = (cut < 0 ? lines : lines.slice(0, cut)).map((l) => l.trim()).filter((l) => l !== "");
  const out: LinuxTick = { sysOk: false, n: {}, batStatus: null, memTotalKb: null, memAvailKb: null, cachedKb: null, cpuMhz: null };
  if (head.length === keys.length && head.every((l, i) => keys[i] === "batStatus" ? /^[A-Za-z ]+$/.test(l) : /^-?\d+$/.test(l) && Number.isSafeInteger(Number(l)))) {
    out.sysOk = true;
    keys.forEach((k, i) => { if (k === "batStatus") out.batStatus = head[i]; else out.n[k] = Number(head[i]); });
  }
  if (cut < 0) return out;
  const rest = lines.slice(cut).join("\n");
  const kb = (name: string): number | null => { const m = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, "m").exec(rest); return m ? Number(m[1]) : null; };
  out.memTotalKb = kb("MemTotal");
  out.memAvailKb = kb("MemAvailable");
  // v12.117: the file cache ("Cached": file pages held in RAM, a model the engine reads among them). Not in RAM's
  // used figure, which is MemTotal less MemAvailable, and MemAvailable counts most of the cache as free.
  out.cachedKb = kb("Cached");
  const mhz = [...rest.matchAll(/^cpu MHz\s*:\s*(\d+(?:\.\d+)?)\s*$/gm)].map((m) => Number(m[1])).filter((v) => v > 0);
  if (mhz.length) out.cpuMhz = mhz.reduce((a, b) => a + b, 0) / mhz.length;
  return out;
}

/** Pure: cat's output for sys_vendor then product_name. Valve's two boards: Jupiter (LCD) and Galileo (OLED). */
export function isDeckDmi(text: string | null): boolean {
  if (text === null) return false;
  const l = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== "");
  return l.length === 2 && l[0] === "Valve" && (l[1] === "Jupiter" || l[1] === "Galileo");
}

export interface BatteryIn { status: string | null; powerUw: number | null; voltUv: number | null; currUa: number | null; acOnline: number | null }

/** Pure: what the battery is giving, in watts, or null unless it is the machine's only supply right now (status
 *  "Discharging", and no charger reported online). power_now where the driver has it and it is above zero, else
 *  voltage x current; some drivers report a discharge current as negative, so its size is taken. */
export function batteryWatts(b: BatteryIn): number | null {
  if (b.status !== "Discharging" || b.acOnline === 1) return null;
  const direct = b.powerUw !== null && b.powerUw > 0 ? b.powerUw / 1e6 : null;
  const product = b.voltUv !== null && b.currUa !== null && b.voltUv > 0 && b.currUa !== 0 ? b.voltUv * Math.abs(b.currUa) / 1e12 : null;
  return within(direct ?? product, 0, 1000);
}

/* ---- NVIDIA: one nvidia-smi, a row a second ---- */

/** Tried in order: a driver that does not know a field refuses the whole query, and the next, plainer set is asked. */
export const NVIDIA_FIELD_SETS = [
  "index,power.draw.average,power.draw.instant,utilization.gpu,temperature.gpu,memory.used,memory.total,clocks.gr,clocks.mem",
  "index,power.draw.average,power.draw.instant,utilization.gpu,temperature.gpu,memory.used,memory.total",
  "index,power.draw,utilization.gpu,temperature.gpu,memory.used,memory.total",
];
export interface NvRow { index: number; watts: number | null; busy: number | null; temp: number | null; usedMib: number | null; totalMib: number | null; gpuMhz: number | null; memMhz: number | null }

/** Pure: one csv,noheader,nounits row of any of the three sets, told apart by its column count. A value the card does
 *  not have prints as "[N/A]" and is null here. The average draw is used where the card has it, else the instant one. */
export function parseNvidiaRow(line: string): NvRow | null {
  const c = line.split(",").map((s) => s.trim());
  if (![6, 7, 9].includes(c.length) || !/^\d{1,3}$/.test(c[0])) return null;
  const num = (s: string, lo: number, hi: number, loOpen: boolean): number | null => {
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
    const v = Number(s);
    return (loOpen ? v > lo : v >= lo) && v <= hi ? v : null;
  };
  const wide = c.length !== 6, o = wide ? 3 : 2;
  const watts = num(c[1], 0, 2000, true) ?? (wide ? num(c[2], 0, 2000, true) : null);
  return {
    index: Number(c[0]), watts, busy: num(c[o], 0, 100, false), temp: num(c[o + 1], -50, 200, false),
    usedMib: num(c[o + 2], 0, 1e7, false), totalMib: num(c[o + 3], 0, 1e7, true),
    gpuMhz: c.length === 9 ? num(c[7], 0, 1e5, true) : null, memMhz: c.length === 9 ? num(c[8], 0, 1e5, true) : null,
  };
}

export interface NvNow { watts: number | null; busy: number | null; temp: number | null; usedMib: number | null; totalMib: number | null; gpuMhz: number | null; memMhz: number | null }

/** Pure: the machine's NVIDIA reading from each card's latest row. Power is the sum over the cards, and null if any
 *  card gave none (a partial sum would read low under the same label). The rest is the card with the most memory. */
export function nvidiaNow(rows: NvRow[]): NvNow | null {
  if (!rows.length) return null;
  const main = rows.reduce((a, b) => (b.totalMib ?? 0) > (a.totalMib ?? 0) ? b : a);
  const watts = rows.every((r) => r.watts !== null) ? rows.reduce((s, r) => s + (r.watts ?? 0), 0) : null;
  return { watts, busy: main.busy, temp: main.temp, usedMib: main.usedMib, totalMib: main.totalMib, gpuMhz: main.gpuMhz, memMhz: main.memMhz };
}

/* ---- Windows: one PowerShell, a line a second ---- */

export interface WinCounters { baseMhz: number | null; availMib: number | null; perfPct: number | null; pkgMw: number | null }

/** Pure: one line of the sampler below, `path=value|path=value`. `base` is the CPU's rated MHz (its first line). Of
 *  the energy meters only the CPU package channels are summed: the others (cores, graphics, memory, _Total) repeat
 *  parts of the same power. Null when the line names nothing known. */
export function parseCounterLine(line: string): WinCounters | null {
  const out: WinCounters = { baseMhz: null, availMib: null, perfPct: null, pkgMw: null };
  let seen = false;
  for (const pair of line.split("|")) {
    const cut = pair.lastIndexOf("=");
    if (cut < 0) continue;
    const path = pair.slice(0, cut).trim().toLowerCase(), raw = pair.slice(cut + 1).trim();
    if (!/^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw)) continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    if (path === "base") out.baseMhz = v;
    else if (path.endsWith("\\memory\\available mbytes")) out.availMib = v;
    else if (path.endsWith("\\processor information(_total)\\% processor performance")) out.perfPct = v;
    else if (/\\energy meter\(rapl_package\d+_pkg\)\\power$/.test(path)) out.pkgMw = (out.pkgMw ?? 0) + v;
    else continue;
    seen = true;
  }
  return seen ? out : null;
}

/** Pure: the PowerShell that samples the counters. Each counter is tried alone first, so one this Windows does not
 *  have cannot fail the rest; `none` when it has none of them. The CPU's current clock is its rated clock (WMI's
 *  MaxClockSpeed) times "% Processor Performance", which is how Task Manager's Speed is reckoned. The loop leaves
 *  when the server's process is gone: a write to a closed pipe does not end a .NET console program by itself.
 *  `serverPid` is PROMPIT's own process id, a whole number, never anything a request sent. */
export function counterScript(serverPid: number): string {
  if (!Number.isSafeInteger(serverPid) || serverPid <= 0) throw new Error("counterScript: not a process id");
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ci=[Globalization.CultureInfo]::InvariantCulture",
    "$mhz=0; $cpu=Get-CimInstance Win32_Processor | Select-Object -First 1; if($cpu -and $cpu.MaxClockSpeed){ $mhz=[int]$cpu.MaxClockSpeed }",
    "[Console]::Out.WriteLine('base=' + $mhz.ToString($ci))",
    "$want=@('\\Memory\\Available MBytes','\\Processor Information(_Total)\\% Processor Performance','\\Energy Meter(*)\\Power')",
    "$ok=@(); foreach($p in $want){ if(Get-Counter -Counter $p -MaxSamples 1 -ErrorAction SilentlyContinue){ $ok+=$p } }",
    "if($ok.Count -eq 0){ [Console]::Out.WriteLine('none'); exit }",
    "Get-Counter -Counter $ok -SampleInterval 1 -Continuous -ErrorAction SilentlyContinue | ForEach-Object {",
    `  if(-not (Get-Process -Id ${serverPid} -ErrorAction SilentlyContinue)){ exit }`,
    "  [Console]::Out.WriteLine((($_.CounterSamples | ForEach-Object { $_.Path + '=' + $_.CookedValue.ToString('R',$ci) }) -join '|'))",
    "}",
  ].join("\n");
}

/** Pure: the CPU figures from the latest counters. The clock within 100 MHz to 10 GHz, the power within 0.3 to 1000 W
 *  (see the note on its unit at the top), else null. */
export function winCpu(c: WinCounters | null): { mhz: number | null; watts: number | null } {
  if (!c) return { mhz: null, watts: null };
  const mhz = c.baseMhz !== null && c.perfPct !== null ? within(c.baseMhz * c.perfPct / 100, 100, 10000) : null;
  return { mhz, watts: c.pkgMw !== null ? within(c.pkgMw / 1000, 0.3, 1000) : null };
}

/* ---- power: one figure, its coverage, its parts ---- */

export const COVER_WHOLE = "Whole device";
export const COVER_NONE = "Not read";
export interface PowerIn { chip: "apu" | "gpu" | null; chipW: number | null; cpuW: number | null; battery: boolean; batW: number | null }
export interface PowerOut { watts: number | null; coverage: string; parts: { k: string; w: number | null }[] }

/** Pure: the headline figure and what it covers. On battery it is the battery's own reading, the whole device, and
 *  "Rest" is what the chip does not account for. Otherwise it is the sum of what could be read and is labelled as
 *  exactly that. An APU's reading already holds the CPU, so no CPU row stands beside it and none is added. */
export function buildPower(p: PowerIn): PowerOut {
  const apu = p.chip === "apu", chipK = apu ? "APU" : "GPU";
  if (p.batW !== null) {
    return { watts: p.batW, coverage: COVER_WHOLE, parts: [{ k: chipK, w: p.chipW }, { k: "Rest", w: p.chipW === null ? null : Math.max(0, p.batW - p.chipW) }] };
  }
  const cpuW = apu ? null : p.cpuW;
  const parts = [{ k: chipK, w: p.chipW }];
  if (p.battery) parts.push({ k: "Rest", w: null });
  else if (!apu) parts.push({ k: "CPU", w: cpuW });
  const coverage = p.chipW !== null && cpuW !== null ? "CPU + GPU" : p.chipW !== null ? (apu ? "APU only" : "GPU only") : cpuW !== null ? "CPU only" : COVER_NONE;
  return { watts: p.chipW === null && cpuW === null ? null : (p.chipW ?? 0) + (cpuW ?? 0), coverage, parts };
}

/* ---- the last 60 seconds ---- */

export interface MeterPoint { at: number; watts: number | null }

/** Pure: the graph's 60 one-second slots on a true time axis, oldest first, the last one "now". A sample stands until
 *  the next one when that came within METER_HOLD_MS (the newest until now, on the same rule); a longer silence and an
 *  unread sample stay null, so the line breaks where nothing was measured. `points` are in time order. */
export function historySlots(points: MeterPoint[], now: number): (number | null)[] {
  const out: (number | null)[] = new Array(METER_SLOTS).fill(null);
  const slot = (t: number): number => METER_SLOTS - 1 - Math.floor((now - t) / 1000);
  points.forEach((p, i) => {
    if (p.watts === null || p.at > now) return;
    const last = i + 1 >= points.length, next = last ? now : points[i + 1].at;
    const from = slot(p.at);
    const to = next - p.at > METER_HOLD_MS ? from : last ? METER_SLOTS - 1 : Math.max(from, slot(next) - 1);
    for (let s = Math.max(0, from); s <= Math.min(METER_SLOTS - 1, to); s++) out[s] = p.watts;
  });
  return out;
}

/* ---- the Deck's last task ---- */

/** The part of prompit_loop.ts's TaskSpeed read here. */
export interface MeterSpeed { requests: number; timed: number; genN: number }
export interface MeterTask {
  startAt: number; speed: MeterSpeed; samples: number; lastAt: number; lastW: number; joules: number;
  coverage: string | null; broken: boolean; mixed: boolean; overlap: boolean;
}
export interface LastTask { coverage: string; wh: number | null; tokens: number | null; tokPerWh: number | null; jPerTok: number | null }

export function newMeterTask(startAt: number, speed: MeterSpeed): MeterTask {
  return { startAt, speed, samples: 0, lastAt: startAt, lastW: 0, joules: 0, coverage: null, broken: false, mixed: false, overlap: false };
}

/** Pure but for `t`: one power sample into a running task. The first sample is taken to have held since the task
 *  began; later ones close a trapezoid with the one before. A hole longer than METER_TASK_GAP_MS, or a change of
 *  coverage (the charger went in or out), spoils the sum rather than being papered over. */
export function meterTaskAdd(t: MeterTask, at: number, watts: number | null, coverage: string): void {
  if (watts === null || at < t.lastAt) return;
  if (t.coverage === null) t.coverage = coverage; else if (t.coverage !== coverage) t.mixed = true;
  const dt = at - t.lastAt;
  if (dt > METER_TASK_GAP_MS) t.broken = true;
  else t.joules += (t.samples === 0 ? watts : (t.lastW + watts) / 2) * dt / 1000;
  t.samples++; t.lastAt = at; t.lastW = watts;
}

/** Pure: a finished task's figures. Energy only from an unbroken run of at least two samples under one coverage with
 *  no other task running beside it; the per-token figures only when every request reported its token count (a cut
 *  request ends before llama.cpp sends one, and its tokens would be missing from the division). */
export function meterTaskFinish(t: MeterTask, endAt: number): LastTask {
  let joules = t.joules, broken = t.broken;
  const tail = endAt - t.lastAt;
  if (t.samples > 0 && tail >= 0 && tail <= METER_TASK_GAP_MS) joules += t.lastW * tail / 1000; else broken = true;
  const ok = t.samples >= 2 && !broken && !t.mixed && !t.overlap && joules > 0;
  const tokens = ok && t.speed.requests > 0 && t.speed.timed === t.speed.requests && t.speed.genN > 0 ? t.speed.genN : null;
  const wh = ok ? joules / 3600 : null;
  return { coverage: t.coverage ?? COVER_NONE, wh, tokens, tokPerWh: wh !== null && tokens !== null ? tokens / wh : null, jPerTok: tokens !== null ? joules / tokens : null };
}

/* ---- the children ---- */

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let carry = "";
  for await (const chunk of stream) {
    carry += dec.decode(chunk, { stream: true });
    for (let nl = carry.indexOf("\n"); nl >= 0; nl = carry.indexOf("\n")) {
      onLine(carry.slice(0, nl).replace(/\r$/, ""));
      carry = carry.slice(nl + 1);
    }
    // No line of these tools is this long: what is not one is dropped, never kept growing.
    if (carry.length > 4096) carry = "";
  }
}

/** One long-running child read a line at a time. `onLine` says whether the line was a reading. A child that ends
 *  without a single reading asks `onDry` whether there is another way to start it, and is given up on otherwise; one
 *  that worked and then ended is started again, at most three times and never within five seconds. On Windows
 *  `confine` puts it in a job that dies with PROMPIT, so a crash cannot leave it running. */
function makeStream(spawn: (signal: AbortSignal) => Deno.ChildProcess, onLine: (line: string) => boolean, onDry: () => boolean, confine: boolean) {
  let child: Deno.ChildProcess | null = null, abort: AbortController | null = null, lease: { release: () => void } | null = null;
  let absent = false, restarts = 0, lastStart = -Infinity, firstStart: number | null = null, gotAny = false;
  const free = (l: { release: () => void } | null): void => { try { l?.release(); } catch { /* already released */ } };
  return {
    /** Started, not given up on, and still silent inside its first `ms`: the page shows nothing rather than "not read". */
    warming(ms: number): boolean { return !absent && !gotAny && firstStart !== null && performance.now() - firstStart < ms; },
    start(): void {
      const now = performance.now();
      if (absent || child || now - lastStart < 5000) return;
      lastStart = now;
      firstStart ??= now;
      const ac = new AbortController();
      let c: Deno.ChildProcess;
      try { c = spawn(ac.signal); } catch { absent = true; return; }
      child = c; abort = ac;
      if (confine) confineEngine(c.pid).then((l) => { if (child === c) lease = l; else free(l); }).catch(() => { /* runs unconfined, as before */ });
      void (async () => {
        let got = false, failed = false;
        try { await readLines(c.stdout, (line) => { if (onLine(line)) { got = true; gotAny = true; } }); }
        catch { failed = !ac.signal.aborted; try { ac.abort(); } catch { /* already ended */ } }
        try { await c.status; } catch { /* aborted */ }
        if (child === c) { child = null; abort = null; free(lease); lease = null; }
        if (ac.signal.aborted && !failed) return; // stopped on purpose
        if (!got && !failed) { if (onDry()) lastStart = -Infinity; else absent = true; }
        else if (++restarts > 3) absent = true;
      })();
    },
    stop(): void {
      const a = abort;
      child = null; abort = null; free(lease); lease = null;
      lastStart = -Infinity; firstStart = null; gotAny = false;
      try { a?.abort(); } catch { /* already ended */ }
    },
  };
}

const STREAM_FRESH_MS = 3000;
let nvSet = 0;
const nvRows = new Map<number, { at: number; row: NvRow }>();
const nvidia = makeStream(
  (signal) => new Deno.Command(nvidiaSmiProgram(), { args: [`--query-gpu=${NVIDIA_FIELD_SETS[nvSet]}`, "--format=csv,noheader,nounits", "-lms", String(METER_TICK_MS)], stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal }).spawn(),
  (line) => { const r = parseNvidiaRow(line); if (r) nvRows.set(r.index, { at: performance.now(), row: r }); return r !== null; },
  () => { if (nvSet + 1 >= NVIDIA_FIELD_SETS.length) return false; nvSet++; return true; },
  IS_WIN,
);

let winBaseMhz: number | null = null;
let winLatest: { at: number; c: WinCounters } | null = null;
const counters = makeStream(
  (signal) => new Deno.Command(windowsTool(WINDOWS_PROGRAMS.powershell), { args: ["-NoProfile", "-NonInteractive", "-Command", counterScript(Deno.pid)], stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal }).spawn(),
  (line) => {
    const c = parseCounterLine(line);
    if (!c) return false;
    if (c.baseMhz !== null) { winBaseMhz = c.baseMhz; return false; } // the opening line, not yet a reading
    winLatest = { at: performance.now(), c: { ...c, baseMhz: winBaseMhz } };
    return true;
  },
  () => false,
  false,
);

function stopStreams(): void {
  nvidia.stop(); counters.stop();
  nvRows.clear(); winLatest = null;
}

/* ---- Linux: what this machine has, found once ---- */

let catPath: string | null | undefined;

/** cat's output, or null. `strict` also wants a clean exit (every file read). The paths are built here, from constants. */
async function cat(paths: string[], cap: number, strict: boolean): Promise<string | null> {
  if (!catPath) return null;
  try {
    const out = await new Deno.Command(catPath, { args: paths, stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(3000) }).output();
    return (strict && !out.success) || out.stdout.length > cap ? null : new TextDecoder().decode(out.stdout);
  } catch { return null; }
}

interface Probe {
  at: number; deck: boolean; nvidia: boolean; amd: boolean; chip: "apu" | "gpu" | null; battery: boolean;
  /** The one-line files this machine answered for, in the order every tick reads them. */
  files: TickFile[];
  vramTotal: number | null; gttCap: number | null;
}
const DRM_MEM = ["mem_info_vram_total", "mem_info_vram_used", "mem_info_gtt_total", "mem_info_gtt_used"]; // parseDrmMemInfo's order
const HWMON_DIRS_READ = 16;

async function probeNow(): Promise<Probe> {
  const p: Probe = { at: performance.now(), deck: false, nvidia: false, amd: false, chip: null, battery: false, files: [], vramTotal: null, gttCap: null };
  if (!IS_LINUX) return p;
  if (catPath === undefined) catPath = ["/usr/bin/cat", "/bin/cat"].find((f) => isFile(f)) ?? null;
  if (!catPath) return p;
  const NUM = /^-?\d+$/, WORDS = /^[A-Za-z ]+$/;
  // Each file is tried by its own cat: one that is missing, or that the driver refuses, is left out and costs no other.
  const first = async (paths: string[], re: RegExp): Promise<string | null> => {
    const got = await Promise.all(paths.map(async (f) => { const t = await cat([f], 1024, true); return t !== null && re.test(t.trim()); }));
    const i = got.indexOf(true);
    return i < 0 ? null : paths[i];
  };
  const add = (key: TickKey, path: string | null): void => { if (path) p.files.push({ key, path }); };

  const cards = Array.from({ length: DRM_CARDS_READ }, (_, n) => `/sys/class/drm/card${n}/device`);
  const [dmi, ttm, ...vendors] = await Promise.all([
    cat(["/sys/class/dmi/id/sys_vendor", "/sys/class/dmi/id/product_name"], 1024, true), cat([TTM_PAGES_LIMIT_FILE], 1024, true),
    ...cards.map((d) => cat([`${d}/vendor`], 1024, true)),
  ]);
  p.deck = isDeckDmi(dmi);
  p.nvidia = vendors.some(isNvidiaVendor);
  // With an NVIDIA card in the machine a small AMD chip beside it is not "the GPU" (as readAmdFree holds).
  const amd = p.nvidia ? [] : cards.filter((_, n) => /^0x1002\s*$/i.test(vendors[n] ?? ""));
  if (amd.length) {
    const mems: (DrmMemInfo | null)[] = await Promise.all(amd.map(async (d) => { const t = await cat(DRM_MEM.map((f) => `${d}/${f}`), 1024, true); return t === null ? null : parseDrmMemInfo(t); }));
    let best = 0;
    mems.forEach((m, i) => { if ((m?.vramTotal ?? 0) > (mems[best]?.vramTotal ?? 0)) best = i; });
    const d = amd[best], m = mems[best];
    // A carve-out of system RAM marks an APU, whose power reading holds the CPU too. A chip with a larger carve-out
    // than SHARED_VRAM_MAX_BYTES is labelled GPU: it then claims less than it covers, never more.
    const shared = m !== null && m.vramTotal <= SHARED_VRAM_MAX_BYTES;
    p.amd = true;
    p.chip = shared ? "apu" : "gpu";
    if (m) {
      p.vramTotal = m.vramTotal;
      if (shared) { const lim = ttm === null ? null : parseTtmPagesLimit(ttm); p.gttCap = lim !== null ? Math.min(m.gttTotal, lim) : m.gttTotal; }
    }
    const name = await first(Array.from({ length: HWMON_DIRS_READ }, (_, n) => `${d}/hwmon/hwmon${n}/name`), /^amdgpu$/);
    const h = name ? name.slice(0, -"/name".length) : null;
    const [power, temp, freq, memFreq, busy, vramUsed, gttUsed] = await Promise.all([
      h ? first([`${h}/power1_average`, `${h}/power1_input`], NUM) : null, h ? first([`${h}/temp1_input`], NUM) : null,
      h ? first([`${h}/freq1_input`], NUM) : null, h && !shared ? first([`${h}/freq2_input`], NUM) : null,
      first([`${d}/gpu_busy_percent`], NUM), m ? first([`${d}/mem_info_vram_used`], NUM) : null, m && shared ? first([`${d}/mem_info_gtt_used`], NUM) : null,
    ]);
    add("chipPower", power); add("chipTemp", temp); add("chipFreq", freq); add("chipMemFreq", memFreq);
    add("busy", busy); add("vramUsed", vramUsed); add("gttUsed", gttUsed);
  }
  const SUPPLY = "/sys/class/power_supply";
  const status = await first(["BAT0", "BAT1", "BAT2"].map((b) => `${SUPPLY}/${b}/status`), WORDS);
  if (status) {
    const b = status.slice(0, -"/status".length);
    const [powerNow, volt, curr, online] = await Promise.all([
      first([`${b}/power_now`], NUM), first([`${b}/voltage_now`], NUM), first([`${b}/current_now`], NUM),
      first(["ACAD", "AC", "AC0", "ADP0", "ADP1"].map((a) => `${SUPPLY}/${a}/online`), NUM),
    ]);
    p.battery = true;
    add("batStatus", status); add("batPower", powerNow);
    if (volt && curr) { add("batVolt", volt); add("batCurr", curr); }
    add("acOnline", online);
  }
  return p;
}

let probing: Promise<Probe> | null = null;
let probed: Probe | null = null;
function probe(): Promise<Probe> {
  probing ??= probeNow().then((p) => (probed = p));
  return probing;
}

/* ---- one reading ---- */

interface Reading {
  at: number; power: PowerOut; mem: { k: string; used: number | null; total: number | null; calm?: boolean }[];
  busy: number | null; temp: number | null; cpuMhz: number | null; gpuMhz: number | null; vramMhz: number | null;
}
let latest: Reading | null = null;
let points: MeterPoint[] = [];
let pointsCoverage = "";
let sysFails = 0;
let lastTask: LastTask | null = null;
const tasks = new Set<MeterTask>();

async function tickOnce(): Promise<void> {
  const p = await probe();
  if (IS_WIN) counters.start();
  if (IS_WIN || (IS_LINUX && (p.nvidia || !p.amd))) nvidia.start();
  let lt: LinuxTick | null = null;
  if (IS_LINUX && catPath) {
    // The odd file may fail without failing the read (a clean exit is not asked for): the parser counts the lines.
    const text = await cat([...p.files.map((f) => f.path), "/proc/meminfo", "/proc/cpuinfo"], 1024 * 1024, false);
    if (text !== null) lt = parseLinuxTick(text, p.files.map((f) => f.key));
    if (p.files.length && !lt?.sysOk) {
      // A file that answered at the probe has stopped answering: look again, at most every half minute.
      if (++sysFails >= 5 && performance.now() - p.at >= 30_000) { sysFails = 0; probing = null; }
    } else sysFails = 0;
  }
  const now = performance.now();
  const n = lt?.sysOk ? lt.n : {};
  const nv = nvidiaNow([...nvRows.values()].filter((v) => now - v.at <= STREAM_FRESH_MS).map((v) => v.row));
  const win = winLatest && now - winLatest.at <= STREAM_FRESH_MS ? winLatest.c : null;
  const wcpu = winCpu(win);
  const MiB = 1024 * 1024;
  const scaled = (v: number | undefined, by: number): number | null => v === undefined ? null : v / by;

  const mem: Reading["mem"] = [];
  let ramUsed: number | null = null, ramTotal: number | null = null;
  if (lt && lt.memTotalKb !== null && lt.memAvailKb !== null && lt.memAvailKb <= lt.memTotalKb) {
    ramTotal = lt.memTotalKb / 1024; ramUsed = (lt.memTotalKb - lt.memAvailKb) / 1024;
  } else if (IS_WIN && win && win.availMib !== null) {
    const total = await readMachineRamMib();
    if (total !== null && win.availMib <= total) { ramTotal = total; ramUsed = total - win.availMib; }
  }
  mem.push({ k: "RAM", used: ramUsed, total: ramTotal });
  // v12.117 (the operator, 17 November 2026: RAM looked idle while a model sat in the cache): Linux only, where it is
  // read. calm: a full cache is the kernel doing its job, so it never turns amber.
  if (lt && ramTotal !== null && lt.cachedKb !== null && lt.cachedKb / 1024 <= ramTotal) mem.push({ k: "File cache", used: lt.cachedKb / 1024, total: ramTotal, calm: true });

  let chip = p.chip, chipW: number | null = null, busy: number | null = null, temp: number | null = null, gpuMhz: number | null = null, vramMhz: number | null = null;
  if (nv) {
    chip = "gpu"; chipW = nv.watts; busy = nv.busy; temp = nv.temp; gpuMhz = nv.gpuMhz; vramMhz = nv.memMhz;
    mem.push({ k: "VRAM", used: nv.totalMib !== null ? nv.usedMib : null, total: nv.usedMib !== null ? nv.totalMib : null });
  } else if (p.amd) {
    chipW = within(scaled(n.chipPower, 1e6), 0, 2000);             // microwatts
    temp = within(scaled(n.chipTemp, 1000), -50, 200);             // millidegrees C
    gpuMhz = within(scaled(n.chipFreq, 1e6), 0, 1e5);              // hertz
    vramMhz = within(scaled(n.chipMemFreq, 1e6), 0, 1e5);
    busy = n.busy !== undefined && n.busy >= 0 && n.busy <= 100 ? n.busy : null;
    const used = (v: number | undefined, total: number | null): { used: number | null; total: number | null } =>
      v !== undefined && total !== null && v >= 0 ? { used: v / MiB, total: total / MiB } : { used: null, total: null };
    mem.push({ k: "VRAM", ...used(n.vramUsed, p.vramTotal) });
    if (p.chip === "apu") mem.push({ k: "Shared", ...used(n.gttUsed, p.gttCap) });
  } else mem.push({ k: "VRAM", used: null, total: null });

  const batW = p.battery && lt?.sysOk ? batteryWatts({ status: lt.batStatus, powerUw: n.batPower ?? null, voltUv: n.batVolt ?? null, currUa: n.batCurr ?? null, acOnline: n.acOnline ?? null }) : null;
  const power = buildPower({ chip, chipW, cpuW: wcpu.watts, battery: p.battery, batW });
  // The graph and its PEAK are of one coverage: when that changes (the charger goes in), the old line is dropped.
  if (power.watts !== null && power.coverage !== pointsCoverage) { points = []; pointsCoverage = power.coverage; }
  points.push({ at: now, watts: power.watts });
  while (points.length && now - points[0].at > METER_SLOTS * 1000 + METER_HOLD_MS) points.shift();
  for (const t of tasks) meterTaskAdd(t, now, power.watts, power.coverage);
  latest = { at: now, power, mem, busy, temp, cpuMhz: within(lt?.cpuMhz, 100, 10000) ?? wcpu.mhz, gpuMhz, vramMhz };
}

/* ---- the sampler: runs while it is watched, or while a Deck task runs ---- */

let leaseUntil = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let ticking: Promise<void> | null = null;
let armed = false;

/** One reading, never two at once. Never rejects. */
function tick(): Promise<void> {
  ticking ??= tickOnce().catch(() => { /* this second reads as not read */ }).finally(() => { ticking = null; });
  return ticking;
}

function schedule(): void {
  if (timer !== null) return;
  const t = setTimeout(() => {
    timer = null;
    if (performance.now() >= leaseUntil && tasks.size === 0) { stopStreams(); return; }
    tick().then(schedule);
  }, METER_TICK_MS);
  timer = t;
  // The sampler never keeps the process alive by itself.
  try { Deno.unrefTimer(t); } catch { /* not a Deno timer */ }
}

/** Called by the server when it starts. Until then the task hooks below do nothing, which is also how every test that
 *  runs a real task stays free of child processes and timers. Starts nothing itself. */
export function armMeter(): void { armed = true; }

/** The server is stopping: no timer and no child is left behind. */
export function killMeterNow(): void {
  leaseUntil = 0;
  tasks.clear();
  if (timer !== null) { clearTimeout(timer); timer = null; }
  stopStreams();
}

/** POST /api/meter: the current reading. Each call keeps the sampler running for METER_LEASE_MS more; it reads no
 *  body and takes nothing from the request. */
export async function meterEndpoint(): Promise<Response> {
  armed = true;
  leaseUntil = performance.now() + METER_LEASE_MS;
  if (!latest || performance.now() - latest.at > METER_FRESH_MS) await tick();
  schedule();
  const now = performance.now(), r = latest;
  const r2 = (v: number | null | undefined): number | null => v === null || v === undefined ? null : round2(v);
  const history = historySlots(points, now).map(r2);
  const read = history.filter((v): v is number => v !== null);
  const out: Record<string, unknown> = {
    deck: probed?.deck === true,
    warming: nvidia.warming(3000) || counters.warming(10_000),
    power: { watts: r2(r?.power.watts), peak: read.length ? Math.max(...read) : null, coverage: r?.power.coverage ?? COVER_NONE, history, parts: (r?.power.parts ?? []).map((x) => ({ k: x.k, w: r2(x.w) })) },
    mem: (r?.mem ?? []).map((m) => ({ k: m.k, used: r2(m.used), total: r2(m.total), ...(m.calm === true ? { calm: true } : {}) })),
    gpu: { busy: r2(r?.busy), temp: r2(r?.temp) },
    clocks: { cpu: r2(r?.cpuMhz), gpu: r2(r?.gpuMhz), vram: r2(r?.vramMhz) },
  };
  if (probed?.deck) out.last = lastTask;
  return json(out);
}

/** A task on the local engine begins. Only the Steam Deck keeps a last-task figure, so this returns null anywhere
 *  else, and null until the server has armed the meter. The sampler runs for as long as the task does. */
export function meterTaskStart(speed: MeterSpeed): MeterTask | null {
  if (!armed || !IS_LINUX || (probed && !probed.deck)) return null;
  const t = newMeterTask(performance.now(), speed);
  // Two tasks at once share one power reading that cannot be split between them: neither gets a figure.
  if (tasks.size) { t.overlap = true; for (const o of tasks) o.overlap = true; }
  tasks.add(t);
  probe().then((p) => {
    if (!p.deck) { tasks.delete(t); return; }
    if (tasks.has(t)) { void tick(); schedule(); }
  }).catch(() => { tasks.delete(t); });
  return t;
}

/** The task ended, however it ended: one last reading, then its figures. Never throws, never awaited by the run. */
export function meterTaskEnd(t: MeterTask | null): void {
  if (!t) return;
  void (async () => {
    try {
      const p = await probe();
      if (!p.deck || !tasks.has(t)) return;
      await tick();
      if (tasks.has(t)) lastTask = meterTaskFinish(t, performance.now());
    } catch { /* no figure for this task */ } finally { tasks.delete(t); }
  })();
}
