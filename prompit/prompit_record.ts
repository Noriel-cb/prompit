// prompit_record.ts
// The record: the per-project audit chain (append, rotate, heal a torn tail, count what was lost), the chain verifier for both records including the rotated generation and the alert sequence, and the self-test that proves the record can record before a run starts.
//
// Moved out of prompit_server.ts byte-for-byte (v11.54). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { baseName, isFile, joinPath, sha256HexSync, statSafe } from "./prompit_core.ts";
import { LOOP_DIR } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { ALERTS_FILE, type AlertLine, CHAIN_GENESIS, appendAlert, auditHeadFor, auditHeads, danglingLine, foreignStateOwner, loopDirFor } from "./prompit_state.ts";

/** Past this, an append-only log is rotated. These files are written every
 *  cycle and read by nobody: on a real project `handoffs.md` reached 123 KB
 *  with no upper bound in sight, and a loop left running overnight has no
 *  natural end. One generation is kept, which is what makes this a bound
 *  rather than a slower leak. */
export const LOOP_LOG_MAX_BYTES = 256_000;

/**
 * Append one line, rotating first. Returns whether the line actually LANDED.
 *
 * The boolean is the point (v11.32). This swallowed every error and returned
 * void, and `loopAudit` advanced the chain head before calling it — so one
 * failed write (a full disk, a Windows file lock, a permission) left every
 * subsequent line chained to a line that was never written. The chain was then
 * permanently and silently broken, and the verifier would report the break at
 * the wrong place: at the first SURVIVING line, blaming a write that was fine.
 *
 * ONE ROTATED GENERATION, FOR EVERY CALLER (v11.50). The bound below is
 * audit.log's documented limit, and `thinking.log` and `handoffs.md` inherit
 * it by using this function — which had only ever been examined for audit.log.
 * A second rotation destroys what the first preserved, so what any reader of
 * these files can see is bounded by two generations of its own `maxBytes`,
 * not by the run's length. `sliceThinkingLog` already reports a window it
 * cannot find as "rotated away" rather than as a task that never thought;
 * that report is the honest end of this bound, not a bug in the reader.
 */
export function loopAppend(project: string, file: string, line: string, maxBytes = LOOP_LOG_MAX_BYTES): boolean {
  try {
    const dir = loopDirFor(project);
    Deno.mkdirSync(dir, { recursive: true });
    const target = joinPath(dir, file);
    // Rotate BEFORE writing, so the cap is a ceiling on the live file rather
    // than a threshold it wanders past. Rotation failing is not fatal: the
    // append below still runs, exactly as it did before this existed.
    try {
      const st = statSafe(target);
      if (st && st.size >= maxBytes) Deno.renameSync(target, target + ".1");
    } catch (e) {
      console.error(`[prompit] could not rotate the loop ${file}: ${e}`);
    }
    // A torn write leaves the file without its final newline, and the next
    // append then MERGES two records into one line — which reads as a single
    // altered record to the verifier and loses one entirely. Heal it here:
    // the cost is one seek per line, on the layer whose whole job is to be
    // trustworthy afterwards.
    const lead = danglingLine(target) ? "\n" : "";
    Deno.writeTextFileSync(target, lead + (line.endsWith("\n") ? line : line + "\n"), { append: true });
    return true;
  } catch (e) {
    // Losing an audit line must never take the run down with it — but the
    // CALLER has to know, or it will chain the next line to this one.
    console.error(`[prompit] could not append to the loop ${file}: ${e}`);
    return false;
  }
}

/** One audit line may not be a document. Newlines are folded so a line stays a
 *  line; without a LENGTH cap as well, a single huge observation became a
 *  multi-megabyte line that no editor would open. */
export const AUDIT_LINE_MAX = 4000;

export const HASH_RE = /^[0-9a-f]{64}$/;

/**
 * THE RECORD MUST PROVE IT CAN RECORD (v11.34).
 *
 * `sandboxSelfTest` proves the walls before every run and `renderSelfTest`
 * proves the render child; nothing proved that the audit log or the alert
 * stream could take a write. So an unattended Prop could run for hours
 * with no audit trail and no alerts - a folder permission, a full disk, a
 * lock - and the v11.33 alert-on-failure remedies share that failure domain,
 * so they are not a substitute for asking first. Same shape as the other
 * two: a real write, into the real directories, refused if it does not
 * read back.
 */
export function recordSelfTest(project: string): { ok: boolean; error?: string } {
  for (const dir of [LOOP_DIR, loopDirFor(project)]) {
    const probe = joinPath(dir, ".record-probe-" + crypto.randomUUID().slice(0, 8));
    try {
      Deno.mkdirSync(dir, { recursive: true });
      Deno.writeTextFileSync(probe, "record self-test\n");
      if (Deno.readTextFileSync(probe) !== "record self-test\n") {
        return { ok: false, error: `${dir}: a probe write did not read back as written` };
      }
    } catch (e) {
      return { ok: false, error: `${dir}: ${redactSecrets(String(e))}` };
    } finally {
      try { Deno.removeSync(probe); } catch { /* never landed */ }
    }
  }
  return { ok: true };
}

/** Audit lines that could not be written since the last one that landed,
 *  PER LOG DIRECTORY (v11.50). Mirrors `alertsDropped` (v11.32): the two
 *  record channels reconcile the same way, and a gap in one is said in the
 *  other's next line.
 *
 *  It was one process-global counter for a per-project log, so a failed write
 *  on project A was never mentioned in A's own chain and was instead confessed
 *  in the next line of whichever OTHER project happened to write next — a
 *  record that says lines were lost from a chain that never lost any, while
 *  the chain that did lose them reads clean. Keyed exactly as `auditHeads` is,
 *  so the two cannot disagree about which log they are talking about. */
export const auditDropped = new Map<string, number>();

// Record kinds a Prop writes (`butler-done`, `butler-task`, `butler-halted`, ...) keep their word since the v12.65
// rename: they sit in hash-chained logs, and the courier reads the alert kinds.
export function loopAudit(project: string, kind: string, text: string): void {
  if (foreignStateOwner()) return;
  const stamp = new Date().toISOString();
  const flat = redactSecrets(String(text)).replace(/[\r\n]+/g, " / ");
  const body = flat.length > AUDIT_LINE_MAX
    ? flat.slice(0, AUDIT_LINE_MAX) + ` …[${flat.length - AUDIT_LINE_MAX} chars cut]`
    : flat;
  // The hash rides LAST, after the body, so every reader that takes fields
  // 0..2 keeps working; loopAuditEndpoint strips it for the UI.
  // What is OWED (v11.34): a line that failed to land is not silent for ever.
  // The next one that lands says how many went, exactly as appendAlert does.
  const dir = loopDirFor(project);
  const owedN = auditDropped.get(dir) ?? 0;
  const owed = owedN ? ` [${owedN} earlier audit line(s) could not be written and are LOST]` : "";
  const line = `${stamp}\t${kind}\t${body}${owed}\t${auditHeadFor(project)}`;
  // Advance the head ONLY if the line landed (v11.32). It used to advance
  // first and append after, into a function that swallowed every error, so a
  // single failed write broke the chain for the rest of the process's life:
  // every later line anchored to a line nobody could read. Forgetting the head
  // instead makes the next line re-prime from the file's real tail, which
  // costs one read and keeps the chain continuous across the gap.
  if (loopAppend(project, "audit.log", line)) { auditHeads.set(dir, sha256HexSync(line)); auditDropped.delete(dir); }
  else {
    auditHeads.delete(dir);
    const n = owedN + 1;
    auditDropped.set(dir, n);
    console.error(`[prompit] could not append an audit line for ${project} (${n} lost so far)`);
  }
}

export interface ChainVerdict {
  ok: boolean;
  /** Lines examined in the live file. */
  lines: number;
  /** Lines that carry a chain field. Everything before the first of them was
   *  written before chaining existed and is anchored by it, not verified. */
  chained: number;
  /** The first place the chain fails, when it does. */
  broken?: { line: number; why: string };  // line 0: the file itself could not be read (M1)
  /** Something worth saying that is not a failure. */
  note?: string;
}

/** v12.75 (review S12): what an unchained line between chained ones is told with, when it looks torn: the line after it
 *  links to this line as it stands (PROMPIT, started again after the cut, takes the head from the file's last line), or
 *  it is the last line and the file ends inside it. Still a break, at the same line and the same severity: a person
 *  decides what it was. */
export const TORN_LINE_NOTE = "; the line after it links to this line as it stands, so this looks like a write that was cut short (torn by a power cut?) rather than an edit";
export const TORN_LAST_LINE_NOTE = "; the file ends inside this line, so this looks like a write that was cut short (torn by a power cut?) rather than an edit";

function tornNote(lines: string[], i: number, endsNl: boolean, prevOf: (line: string) => string | null): string {
  if (i === lines.length - 1) return endsNl ? "" : TORN_LAST_LINE_NOTE;
  return prevOf(lines[i + 1]) === sha256HexSync(lines[i]) ? TORN_LINE_NOTE : "";
}

/** Walk a chained file. `prevOf` says where a line's chain field is and
 *  returns null for an unchained (pre-v11.13) line. */
export function verifyChain(file: string, prevOf: (line: string) => string | null): ChainVerdict {
  let text = "";
  // Audit wave B (M1): only a file that is not there is "no file". Any other read failure (a folder where the file
  // should be, a permission or lock problem) used to read as "no file" and verify OK, which is the answer a forger
  // wants; now it is a failure that says why.
  try { text = Deno.readTextFileSync(file); } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { ok: true, lines: 0, chained: 0, note: "no file" };
    return { ok: false, lines: 0, chained: 0, broken: { line: 0, why: `the file could not be read (${e instanceof Error ? e.name : "error"})` } };
  }
  const lines = text.split(/\r?\n/).filter((l) => l.length);
  let chained = 0;
  let expected: string | null = null;        // null until the first chained line
  for (let i = 0; i < lines.length; i++) {
    const prev = prevOf(lines[i]);
    if (prev === null) {
      if (chained) {
        const torn = tornNote(lines, i, text.endsWith("\n"), prevOf);
        return { ok: false, lines: lines.length, chained, broken: { line: i + 1, why: "an unchained line after chained ones" + torn } };
      }
      expected = null;
      continue;
    }
    if (chained === 0) {
      // The first link: genesis for a file that was born chained, otherwise
      // the hash of whatever line stood before it — a pre-chain line in this
      // file, or the last line of a rotated one.
      let before: string;
      let rotatedPresent = false;
      if (i > 0) before = sha256HexSync(lines[i - 1]);
      else {
        let prior: string | null = null;
        try {
          const t = Deno.readTextFileSync(file + ".1").split(/\r?\n/).filter((l) => l.length);
          rotatedPresent = true;
          prior = t.length ? t[t.length - 1] : null;
        } catch { prior = null; }
        before = prior === null ? CHAIN_GENESIS : sha256HexSync(prior);
      }
      if (prev !== before) {
        // THE EXCUSE, NARROWED (v11.32). It used to fire whenever the first
        // line failed to anchor, without ever asking whether the rotated
        // generation was on disk — so deleting the first N lines of the log
        // verified as OK, with a note whose own words ("no longer present")
        // were false. Amputating the head is exactly the cut a forger makes:
        // `start`, `budget`, `sandbox-ceilings` and any early boundary or
        // containment line all live there. Measured: 10 lines cut to 6, and
        // cut to 1, both reported ok with .1 sitting right beside them.
        //
        // Now it is taken only when nothing on this disk can explain the
        // anchor. The residual case — head cut AND .1 deleted — stays
        // indistinguishable from an honest rotate-away and is said so here
        // rather than papered over; closing it needs a counter the audit
        // chain does not carry.
        if (i === 0 && !rotatedPresent && prev !== CHAIN_GENESIS) {
          const note = "starts from a rotated file that is no longer present";
          chained++;
          expected = sha256HexSync(lines[i]);
          return continueVerify(lines, i + 1, expected, chained, prevOf, note, text.endsWith("\n"));
        }
        return {
          ok: false, lines: lines.length, chained,
          broken: {
            line: i + 1,
            why: i === 0 && rotatedPresent
              ? `the first line does not anchor to the end of ${baseName(file)}.1 — lines were removed from the head of this file, or the rotated generation was altered`
              : "first chained line does not anchor to what precedes it",
          },
        };
      }
    } else if (prev !== expected) {
      return { ok: false, lines: lines.length, chained, broken: { line: i + 1, why: "prev does not match the hash of the line before it (a line was altered, removed or inserted)" } };
    }
    chained++;
    expected = sha256HexSync(lines[i]);
  }
  // Audit wave B (M1): lines and not one of them chained is what stripping every chain field leaves, and it used to
  // verify OK. A log written before chaining existed (v11.13) reads the same way and is flagged too (the operator's
  // pick, 2026-12-02): nothing on disk tells the two apart.
  if (lines.length && chained === 0) {
    return { ok: false, lines: lines.length, chained, broken: { line: 1, why: "the file has lines but none of them is chained (its chain fields were removed, or it was written before chaining)" } };
  }
  return { ok: true, lines: lines.length, chained };
}

export function continueVerify(
  lines: string[], from: number, expected: string, chained: number,
  prevOf: (line: string) => string | null, note: string, endsNl = true,
): ChainVerdict {
  for (let i = from; i < lines.length; i++) {
    const prev = prevOf(lines[i]);
    if (prev === null) {
      const torn = tornNote(lines, i, endsNl, prevOf);   // v12.75 (review S12)
      return { ok: false, lines: lines.length, chained, broken: { line: i + 1, why: "an unchained line after chained ones" + torn }, note };
    }
    if (prev !== expected) return { ok: false, lines: lines.length, chained, broken: { line: i + 1, why: "prev does not match the hash of the line before it (a line was altered, removed or inserted)" }, note };
    chained++;
    expected = sha256HexSync(lines[i]);
  }
  return { ok: true, lines: lines.length, chained, note };
}

export function auditPrevOf(line: string): string | null {
  const last = line.slice(line.lastIndexOf("\t") + 1);
  return HASH_RE.test(last) ? last : null;
}

/**
 * Verify the ROTATED generation and then the live file, as one chain (v11.32).
 *
 * `loopAppend` rotates to a fixed `.1`, so the second rotation overwrites the
 * first and history leaves the disk — and until this existed nothing ever
 * looked at `.1` at all, so a rewritten rotated generation verified clean and
 * every alert's `audit_head` anchor pointing into it was unresolvable with
 * the verifier still answering ok.
 *
 * Verifying it first and carrying the count means a break THERE is reported,
 * and the verdict says how much of the record it actually covers. What this
 * does NOT do is recover a generation already overwritten; that needs
 * timestamped rotation, which changes what is on operators' disks and is
 * recorded as open rather than taken quietly.
 */
export function verifyChainWithRotated(file: string, prevOf: (line: string) => string | null): ChainVerdict {
  const rotated = file + ".1";
  if (!isFile(rotated)) return verifyChain(file, prevOf);
  const old = verifyChain(rotated, prevOf);
  if (!old.ok) {
    return { ...old, note: `the rotated generation (${baseName(rotated)}) is broken; the live file was not walked` };
  }
  const live = verifyChain(file, prevOf);
  const covered = `${old.chained} line(s) in ${baseName(rotated)} + ${live.chained} live`;
  return { ...live, note: live.note ? `${live.note}; ${covered}` : covered };
}

export function verifyAuditChain(project: string): ChainVerdict {
  return verifyChainWithRotated(joinPath(loopDirFor(project), "audit.log"), auditPrevOf);
}

/**
 * #1 (v11.34): verifyAuditChain used to be reachable only through the
 * manual GET /api/loop/audit/verify route, which nothing in the app, in
 * --doctor, or in the courier ever called — so a broken or forged audit
 * chain sat silent until a human hand-constructed that request with the
 * launch token. Called now at loop/butler start and at stop (the courier
 * already verifies the ALERT chain's continuity on every poll, so this is
 * scoped to the audit chain, the half nothing else was watching). A break
 * is raised on the alert stream at "trip" severity, same as containment,
 * so it rides the same off-box path the operator already has wired to
 * their phone. Read-only: it never writes to audit.log itself.
 */
/** The break each project's chain was last reported with, so the SAME break
 *  is paged once and not on every run start and stop for ever (#1,
 *  amendment). A different break, or the chain healing and breaking again,
 *  is a new report. Keyed like auditHeads, on the resolved directory. */
export const chainBreakReported = new Map<string, string>();

export function verifyAuditChainAndAlert(project: string, when: string): void {
  const v = verifyAuditChain(project);
  const key = loopDirFor(project);
  if (v.ok) { chainBreakReported.delete(key); return; }
  const why = v.broken ? (v.broken.line ? `line ${v.broken.line}: ` : "") + v.broken.why : (v.note ?? "audit chain broken");
  if (chainBreakReported.get(key) === why) {
    // Already on the phone. The audit line still says so every time; the
    // page does not repeat.
    loopAudit(project, "chain-broken", `${when}: ${why} (already reported)`);
    return;
  }
  chainBreakReported.set(key, why);
  appendAlert("chain-broken", project, `${when}: ${why}`, "trip");
}

export function alertPrevOf(line: string): string | null {
  try {
    const p = (JSON.parse(line) as { prev?: unknown }).prev;
    return typeof p === "string" && HASH_RE.test(p) ? p : null;
  } catch { return null; }
}

/** Where the alert stream's SEQUENCE stops being continuous, across the
 *  rotated generation and the live file as one stream.
 *
 *  The hash chain and the sequence are two different promises, and only the
 *  first was ever checked (v11.50). A stream whose numbering silently reset is
 *  hash-consistent — every line still names its predecessor — so `--doctor`
 *  and `GET /api/alerts` told an operator investigating exactly that failure
 *  that the chain verified OK. It is the one diagnostic surface built for the
 *  situation, and it gave false reassurance. The courier makes this check
 *  locally on every poll; the server made it nowhere. */
export function alertSeqBreak(): { line: number; why: string } | null {
  let prev: number | null = null;
  let n = 0;
  for (const f of [ALERTS_FILE + ".1", ALERTS_FILE]) {
    let text = "";
    try { text = Deno.readTextFileSync(f); } catch { continue; }
    for (const l of text.split(/\r?\n/).filter((x) => x.length)) {
      n++;
      let seq: number | null = null;
      try {
        const v = (JSON.parse(l) as { seq?: unknown }).seq;
        seq = typeof v === "number" && Number.isFinite(v) ? v : null;
      } catch { seq = null; }
      // An unparseable line is the hash verifier's business, not this one.
      if (seq === null) { prev = null; continue; }
      if (prev !== null && seq !== prev + 1) {
        return {
          line: n,
          why: seq <= prev
            ? `the sequence went BACKWARDS, from ${prev} to ${seq}: the courier discards everything at or below what it has already delivered, so alerts from here on never left this machine`
            : `the sequence jumps from ${prev} to ${seq}, so ${seq - prev - 1} line(s) are missing`,
        };
      }
      prev = seq;
    }
  }
  return null;
}

export function verifyAlertChain(): ChainVerdict {
  const v = verifyChainWithRotated(ALERTS_FILE, alertPrevOf);
  if (!v.ok) return v;
  const gap = alertSeqBreak();
  if (!gap) return v;
  return { ...v, ok: false, broken: { line: gap.line, why: gap.why + " (counted across the rotated generation and the live file)" } };
}

export function readAlerts(limit: number): AlertLine[] {
  let text = "";
  try { text = Deno.readTextFileSync(ALERTS_FILE); } catch { return []; }
  const out: AlertLine[] = [];
  for (const l of text.split(/\r?\n/).filter((l) => l.length).slice(-limit)) {
    try { out.push(JSON.parse(l) as AlertLine); } catch { /* a broken line is verify's business */ }
  }
  return out;
}
