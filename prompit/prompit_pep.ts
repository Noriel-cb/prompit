// prompit_pep.ts
// Pep mode's write path (v11.63): writePepFiles. Next version: and the copy of the chat a Pep request sends (pepTranscript). Every model-originated write here carries writeRefusedReason, rulesFileRefusal, the operator's fences and safeTarget, scoped to the chat's own folder when there is one.
//
// Moved out of prompit_server.ts byte-for-byte (v11.63). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type EnforceRules, parseEnforce, canaryRefusal, enforceRefusal, denyReadChangeRefusal, denyWriteRefusal } from "./prompit_rules.ts";
// Next version (the read wall, part 1): on a line of its own, so an import added beside the one below does not meet it.
import { linkedRel } from "./prompit_paths.ts";
import { joinPath, ensureParentDir, fileEnding, withFinalNewline, isFile } from "./prompit_core.ts";
import { writeRefusedReason, rulesFileRefusal, safeTarget, pathRefusalReason, hardLinkWriteRefusal, credentialChangeRefusal, canonicalRel } from "./prompit_paths.ts";
import { extractFileFences, type ActOutcome } from "./prompit_actions.ts";
import { normalizeTranscript, CHAT_MAX_MESSAGES, type ChatMsg, keptFiguresChars, cleanFigures } from "./prompit_chats.ts";

/**
 * One-shot's writes, as their own function so a test can assert the REFUSALS
 * rather than the intention behind them (the §4.2 #1 lesson, and the shape
 * rulesBlockForModel took for the same reason).
 *
 * The guard set is deliberately the MODEL-WRITE one, not the endpoint's: these are
 * MODEL-originated writes. writeRefusedReason keeps them out of the places no
 * model may write, rulesFileRefusal keeps a model from editing the rules that
 * bind it (§4.4w), and safeTarget confines the rest to the project. Losing the
 * review gate cost the operator a look; it did not cost the project a wall.
 */
/**
 * @param scope A folder inside `root` that every path is written under, or ""
 *   for the ordinary case. The chats home uses it (v11.49) to keep each
 *   chat's files in its own folder. It only ever NARROWS: the guards run on
 *   the full path from the project root, and resolution runs against the
 *   scope, so a path that climbs out of the chat's folder is refused here
 *   rather than landing in another chat's.
 */
export function writePepFiles(
  root: string,
  files: { rel: string; content: string }[],
  scope = "",
  /** The project's own PROMPIT-ENFORCE rules. Pep mode applied NONE of them:
   *  `deny-write:`, `canary:` and `max-file-bytes:` were honoured by the loop
   *  and Prop write paths and by nothing else, so the one mode that still
   *  writes in-process was the one that ignored the operator's own fences. */
  enforce: EnforceRules = parseEnforce(""),
  /** v12.69: a refusal the caller owns, judged on the path from the project root (the support wall, which needs the
   *  project's name and lives above this module). */
  wall: (rel: string) => string | null = () => null,
  /** Next version (links): the walls alone (no hold of the caller's), asked of where a path really is when a link inside
   *  the project leads elsewhere (pepLinkedRefusal). None by default, so a caller that passes none is as before. */
  linkedWall: (rel: string) => string | null = () => null,
): { wrote: string[]; refused: string[]; verdicts: PepVerdict[] } {
  const wrote: string[] = [];
  const refused: string[] = [];
  // Next version: what became of each block, item for item with `files`, for its card in the chat.
  const verdicts: PepVerdict[] = files.map(() => ({ ok: false, why: "not written" }));
  // Two blocks for one path in one reply is a model correcting itself: the
  // LAST wins, exactly as the sandboxed write path resolves it. Writing both
  // in order would land the draft, then the correction, and report two files.
  const lastIdxFor = new Map<string, number>();
  files.forEach((f, i) => lastIdxFor.set(f.rel, i));
  const base = scope ? joinPath(root, scope) : root;
  files.forEach((f, i) => {
    if (lastIdxFor.get(f.rel) !== i) { verdicts[i] = { ok: false, why: "superseded by a later block for the same path in this reply", superseded: true }; return; }
    // Judged on the path from the PROJECT root, which is the one that is
    // true: a chat folder's own PROMPIT.md is not the rules file, and a
    // .prompit_trash segment is refused wherever it sits.
    const rel = scope ? scope + "/" + f.rel : f.rel;
    const why = pepWriteRefusal(base, rel, f.rel, enforce, wall, new TextEncoder().encode(f.content ?? "").length);
    const abs = why ? null : safeTarget(base, f.rel);
    if (why || !abs) {
      refused.push(`${rel}: ${why ?? pathRefusalReason(base, f.rel)}`);
      verdicts[i] = { ok: false, why: refused[refused.length - 1] };
      return;
    }
    // v12.69 (S24): never through a hard link, which would change the same bytes under their other name too.
    const linked = hardLinkWriteRefusal(abs, rel);
    if (linked) { refused.push(`${rel}: ${linked}`); verdicts[i] = { ok: false, why: refused[refused.length - 1] }; return; }
    // Next version (the read wall, part 1): the project's fences of where the file really is, when a link inside the
    // project leads elsewhere, after every refusal of the spelled path.
    const through = pepLinkedRefusal(base, rel, f.rel, enforce, root, linkedWall);
    if (through) { refused.push(`${rel}: ${through}`); verdicts[i] = { ok: false, why: refused[refused.length - 1] }; return; }
    // v12.59: the file's own last newline is kept (withFinalNewline), and the size cap is asked again of the bytes
    // that will land, so the newline can never carry a file past it.
    const content = withFinalNewline(f.content ?? "", fileEnding(abs));
    const late = content === f.content ? null : enforceRefusal(enforce, rel, new TextEncoder().encode(content).length);
    if (late) { refused.push(`${rel}: ${late}`); verdicts[i] = { ok: false, why: refused[refused.length - 1] }; return; }
    try {
      ensureParentDir(abs);
      Deno.writeTextFileSync(abs, content);
      wrote.push(rel);
      verdicts[i] = { ok: true };
    } catch (e) {
      refused.push(`${rel}: ${(e as Error).message}`);
      verdicts[i] = { ok: false, why: refused[refused.length - 1] };
    }
  });
  return { wrote, refused, verdicts };
}

/** Next version (the read wall, part 1): the project's fences of where `rel` (from the project `root`; `frel` the same file
 *  from `base`) really is, when a link inside the project leads elsewhere (linkedRel), or null. Asked after every refusal
 *  of the spelled path, in pepWriteRefusal's order and in that place's own words, naming the path the model spelled: the
 *  canary, a deny-read file that is there, and deny-write. Next version (links): `wall` (the support wall and the issue
 *  desk's, asked of the real path) comes where pepWriteRefusal asks the wall, right after the canary. */
export function pepLinkedRefusal(base: string, rel: string, frel: string, enforce: EnforceRules, root: string, wall: (rel: string) => string | null = () => null): string | null {
  const real = linkedRel(root, rel);
  if (real === null) return null;
  const at = safeTarget(base, frel);
  return canaryRefusal(enforce, real, rel)
    ?? wall(real)
    ?? (at && isFile(at) ? denyReadChangeRefusal(enforce, real) : null)
    ?? denyWriteRefusal(enforce, real);
}

/** Next version: one Pep block's verdict. `why` is the line the NOT written notice shows (or, superseded, why it was not
 *  written at all). */
export type PepVerdict = { ok: true } | { ok: false; why: string; superseded?: true };

/** Why a Pep model may not write `rel` (the path from the project root; `frel` the same file from `base`, the chat's
 *  folder or the root), or null. writePepFiles' refusals in their order, as one function since v12.72 so a Pep image is
 *  refused by exactly what a Pep file is. The caller still confines the path with safeTarget(base, frel). */
export function pepWriteRefusal(base: string, rel: string, frel: string, enforce: EnforceRules, wall: (rel: string) => string | null, bytes: number): string | null {
  // v12.64: a deny-read file that is already there is not overwritten (denyReadChangeRefusal); a new one may be made.
  // v12.75 (review F2): nor a credential file that is already there (credentialChangeRefusal).
  return writeRefusedReason(rel) ?? rulesFileRefusal(rel)
    ?? canaryRefusal(enforce, rel)
    ?? wall(rel)
    ?? (() => { const at = safeTarget(base, frel); return at && isFile(at) ? denyReadChangeRefusal(enforce, rel) ?? credentialChangeRefusal(rel) : null; })()
    ?? enforceRefusal(enforce, rel, bytes);
}

/* --- what Pep is sent (next version) -------------------------------------------------------------------------------
 *
 * Two things shape the copy of the chat a Pep request sends, and neither touches the chat that is saved:
 *  - ONE COPY OF EACH FILE. An older reply's file block (its fences and body) is sent as one line once a later reply
 *    wrote the same path, by PROMPIT's own record of that reply (its outcomes, ChatMsg.acts). The block's edges are the
 *    parser's own (extractFileFences). A reply with no recorded outcomes is sent as it is.
 *  - DROPPED IN BLOCKS. When the turns no longer fit, the oldest go until about three quarters of the room is used, and
 *    the start then stays put until the room is full again, so the first turn sent is the same from one message to the
 *    next and the engine's prompt cache holds. Where three quarters would leave the message being sent alone, the oldest
 *    go only until the whole room is used, as before. The cut is found again from the chat itself every time, by
 *    replaying it one message at a time, each sized as it was sent then. The first turn sent says what is not shown. */

/** The line an older version of a file is sent as. */
export function pepStandIn(rel: string): string {
  return `[PROMPIT: an earlier version of ${rel} stood here. The newest one is further down.]`;
}
/** After a drop, the turns sent fill at most this share of the room. */
export const PEP_DROP_TO_SHARE = 0.75;
/** The files the dropped-turns line names, newest first. */
export const PEP_DROPPED_FILES_SHOWN = 12;

/** One file block of one reply, as the parser reads it: the lines it spans (`tail`, when the closing fence carried prose,
 *  is that prose, which stays), its path, its kind (a labelled block is a file one), whether it was cut off, and whether
 *  PROMPIT's record says it was written. */
interface PepBlock { start: number; end: number; tail: string | null; rel: string; key: string; kind: "file" | "continue"; cut: boolean; done: boolean }

/** The file blocks of one reply, in order, with their edges from extractFileFences: a closed block runs from its opening
 *  line to the line before the next line the parser kept or the next block, whichever comes first; a cut one to the end.
 *  PURE. */
export function pepFileBlocks(text: string, acts: ActOutcome[] | null): PepBlock[] {
  const x = extractFileFences(text);
  const lines = text.split("\n");
  const kept = x.masked.split("\n");
  const open: { at: number; rel: string; kind: PepBlock["kind"]; cut: boolean }[] = [
    ...x.fileAt.map((at, i) => ({ at, rel: x.files[i].rel, kind: "file" as const, cut: false })),
    ...x.labelledAt.map((at, i) => ({ at, rel: x.labelled[i].rel, kind: "file" as const, cut: false })),
    ...x.continueAt.map((at, i) => ({ at, rel: x.continues[i].rel, kind: "continue" as const, cut: false })),
    ...(x.truncated && x.truncatedAt !== null ? [{ at: x.truncatedAt, rel: x.truncated.rel, kind: x.truncatedVerb === "continue" ? "continue" as const : "file" as const, cut: true }] : []),
  ].sort((a, b) => a.at - b.at);
  return open.map((b, k) => {
    let end = lines.length - 1, tail: string | null = null;
    if (!b.cut) {
      const nextBlock = k + 1 < open.length ? open[k + 1].at : lines.length;
      const oi = x.origin.findIndex((o) => o > b.at);
      const next = oi < 0 ? lines.length : x.origin[oi];
      // Prose glued to the closing fence is kept by the parser as that line's text: the block ends on that line.
      if (next < nextBlock && kept[oi] !== lines[next]) { end = next; tail = kept[oi]; } else end = Math.min(next, nextBlock) - 1;
    }
    const done = !!acts && acts.some((a) => a.at === b.at && a.o === "done");
    return { start: b.at, end, tail, rel: b.rel, key: canonicalRel(b.rel), kind: b.kind, cut: b.cut, done };
  });
}

/** One message's replies (by `parts`, one when it has none) and their recorded outcomes (null when the message holds
 *  none, or they do not line up with its replies). */
function repliesOf(m: ChatMsg): { texts: string[]; acts: (ActOutcome[] | null)[] } {
  const c = m.content;
  const parts = m.parts && m.parts.length > 1 ? m.parts : [0];
  const texts = parts.map((p, k) => c.slice(p, k + 1 < parts.length ? parts[k + 1] - 2 : c.length));
  // The replies are joined by a blank line (normalizeTranscript); anything else is not a split to trust.
  const sound = parts.every((p, k) => k === 0 || c.slice(p - 2, p) === "\n\n");
  if (!sound) return { texts: [c], acts: [null] };
  const acts = Array.isArray(m.acts) && m.acts.length === texts.length ? m.acts.map((a) => Array.isArray(a) ? a : null) : texts.map(() => null);
  return { texts, acts };
}

/** What one chat, normalized, is made of for Pep's copy: each message's replies and file blocks, each block's saving
 *  when it is sent as one line, and the message whose write made it an older version (never, when none did). PURE. */
function pepChatShape(msgs: ChatMsg[]) {
  const rows = msgs.map((m) => {
    if (m.role !== "assistant") return { replies: [] as { text: string; recorded: boolean; blocks: (PepBlock & { by: number; saving: number })[] }[] };
    const r = repliesOf(m);
    return { replies: r.texts.map((text, k) => ({ text, recorded: r.acts[k] !== null, blocks: pepFileBlocks(text, r.acts[k]).map((b) => ({ ...b, by: Infinity, saving: 0 })) })) };
  });
  // A block is an older version once a LATER reply wrote its path (a whole block, or a cut one that was joined and
  // written). A continue block writes nothing on its own: it is part of the copy its cut block began.
  const writers = new Map<string, { msg: number; reply: number }[]>();
  rows.forEach((row, i) => row.replies.forEach((rep, k) => { for (const b of rep.blocks) if (b.done && b.kind === "file") (writers.get(b.key) ?? writers.set(b.key, []).get(b.key)!).push({ msg: i, reply: k }); }));
  rows.forEach((row, i) => row.replies.forEach((rep, k) => {
    if (!rep.recorded) return;
    const lines = rep.text.split("\n");
    for (const b of rep.blocks) {
      const w = (writers.get(b.key) ?? []).find((v) => v.msg > i || (v.msg === i && v.reply > k));
      if (!w) continue;
      b.by = w.msg;
      const was = lines.slice(b.start, b.end + 1).join("\n").length;
      b.saving = was - (pepStandIn(b.rel).length + (b.tail !== null ? b.tail.length + 1 : 0));
    }
  }));
  return rows;
}

/** A message as it is sent once every write before message `upTo` is counted: its older file blocks as one line each. */
function pepCollapsed(m: ChatMsg, row: ReturnType<typeof pepChatShape>[number], upTo: number): ChatMsg {
  if (!row.replies.some((r) => r.blocks.some((b) => b.by < upTo))) return m;
  const texts = row.replies.map((rep) => {
    const lines = rep.text.split("\n");
    for (const b of [...rep.blocks].reverse()) {
      if (!(b.by < upTo)) continue;
      lines.splice(b.start, b.end - b.start + 1, pepStandIn(b.rel), ...(b.tail !== null ? [b.tail] : []));
    }
    return lines.join("\n");
  });
  const parts: number[] = [];
  let at = 0;
  for (const t of texts) { parts.push(at); at += t.length + 2; }
  const { acts: _acts, parts: _parts, ...rest } = m;
  return { ...rest, content: texts.join("\n\n"), ...(parts.length > 1 ? { parts } : {}) };
}

/** Next version: the budget figures a Pep message keeps, worked out ONCE, before its first request, and put on its turn
 *  (ChatMsg.figures). The budget note was added to the newest message at send time and never kept, so the next request
 *  re-sent that message without it and the engine's prompt cache stopped matching there: a follow-up read the whole
 *  conversation again. `figuresFor` is the arithmetic the request is sized with (requestBudget, then stepFigures), ""
 *  where no note would be sent (a cloud provider, no room). Sized again with the figures in place, as the loop does,
 *  since they are part of the prompt; the second answer stands. None for a newest turn that is not the operator's or
 *  that carries a picture: that request goes out as before. PURE apart from `figuresFor`. */
export function pepTurnFigures(messages: ChatMsg[], figuresFor: (msgs: ChatMsg[]) => string): { figures: string; messages: ChatMsg[] } {
  const at = messages.length - 1;
  const last = messages[at];
  if (!last || last.role !== "user" || (last.images?.length ?? 0) > 0) return { figures: "", messages };
  const { figures: _old, ...bare } = last;
  const first = cleanFigures(figuresFor([...messages.slice(0, at), bare])) ?? "";
  if (!first) return { figures: "", messages: [...messages.slice(0, at), bare] };
  const figures = cleanFigures(figuresFor([...messages.slice(0, at), { ...bare, figures: first }])) || first;
  return { figures, messages: [...messages.slice(0, at), { ...bare, figures }] };
}

/** The line the first turn sent opens with when `dropped` turns are not sent: how many, and the files PROMPIT's record
 *  says were written in them, newest first. PURE. */
export function pepDroppedLine(dropped: number, files: string[]): string {
  const shown = files.slice(0, PEP_DROPPED_FILES_SHOWN);
  const more = files.length - shown.length;
  return `[PROMPIT: ${dropped} earlier turn(s) of this chat are not shown, they no longer fit.` +
    (shown.length ? ` Files written in them: ${shown.join(", ")}${more ? `, and ${more} more` : ""}.` : "") + "]";
}

/** The copy of the chat a Pep request sends: `fullTurn` (the saved chat and the message being sent) normalized, its older
 *  file blocks sent as one line each, and its oldest turns dropped in blocks to fit `budget` characters. `dropped` is the
 *  number of turns (user and assistant messages) not sent. The saved chat is never changed. PURE. */
export function pepTranscript(fullTurn: ChatMsg[], budget: number): { messages: ChatMsg[]; dropped: number } {
  // Merged and cleaned as every request is, never trimmed here: the trim is the replay below. (normalizeTranscript keeps
  // the newest CHAT_MAX_MESSAGES whatever the budget, so past the saved chat's cap the dropped count is a lower bound.)
  const msgs = normalizeTranscript(fullTurn, Number.MAX_SAFE_INTEGER);
  const rows = pepChatShape(msgs);
  /** A message's size as sent when message `upTo` was: notes are not sent, and count nothing. Next version: a turn's kept
   *  budget figures are sent with it, so they count (keptFiguresChars). */
  const size = (i: number, upTo: number): number => msgs[i].role === "note" ? 0
    : msgs[i].content.length + keptFiguresChars(msgs[i]) - rows[i].replies.reduce((n, r) => n + r.blocks.reduce((s, b) => s + (b.by < upTo ? b.saving : 0), 0), 0);
  const isTurn = (i: number) => msgs[i].role !== "note";
  /** The files written in messages before `s`, newest first, each once. */
  const writtenBefore = (s: number): string[] => {
    const seen = new Set<string>(), out: string[] = [];
    for (let i = s - 1; i >= 0; i--) {
      for (const rep of [...rows[i].replies].reverse()) for (const b of [...rep.blocks].reverse()) {
        if (b.done && b.kind === "file" && b.key && !seen.has(b.key)) { seen.add(b.key); out.push(b.rel); }
      }
    }
    return out;
  };
  const turnsBefore = (s: number) => { let n = 0; for (let i = 0; i < s; i++) if (isTurn(i)) n++; return n; };
  const lineLen = (s: number) => { const n = turnsBefore(s); return n ? pepDroppedLine(n, writtenBefore(s)).length + 1 : 0; };
  /** Whether the turns from `s` sent with message `u` fit in `room` characters and `count` messages. */
  const fits = (s: number, u: number, room: number, count: number) => {
    if (u - s + 1 > count) return false;
    let n = lineLen(s);
    for (let i = s; i <= u && n <= room; i++) n += size(i, u);
    return n <= room;
  };
  /** A start the real trim allows: the first turn from it is not an assistant's. */
  const startsRight = (s: number) => { for (let i = s; i < msgs.length; i++) if (isTurn(i)) return msgs[i].role !== "assistant"; return true; };
  /** Whether a turn lies from `a` up to (not including) `b`: a note sends nothing. */
  const turnBetween = (a: number, b: number) => { for (let i = a; i < b; i++) if (isTurn(i)) return true; return false; };
  let s = 0;
  for (let u = 0; u < msgs.length; u++) {
    if (msgs[u].role !== "user") continue;
    if (fits(s, u, budget, CHAT_MAX_MESSAGES)) continue;
    // Over: drop the oldest turns until about three quarters of the room is used, never past the message being sent.
    let to = s + 1;
    while (to < u && !(startsRight(to) && fits(to, u, budget * PEP_DROP_TO_SHARE, Math.floor(CHAT_MAX_MESSAGES * PEP_DROP_TO_SHARE)))) to++;
    // When that would send the message alone (no turn before it fits three quarters, as when the model's last reply is
    // most of the room), the earliest start that fits the whole room is taken instead, as the trim keeps for every other
    // request: the model's own last reply is never dropped while it fits. Alone only when none fits the whole room either.
    if (!turnBetween(to, u)) {
      let whole = s + 1;
      while (whole < to && !(startsRight(whole) && fits(whole, u, budget, CHAT_MAX_MESSAGES))) whole++;
      to = whole;
    }
    s = to;
  }
  while (s < msgs.length && !startsRight(s)) s++;
  const sent = msgs.slice(s).map((m, k) => pepCollapsed(m, rows[s + k], Infinity));
  const dropped = turnsBefore(s);
  if (dropped) {
    const first = sent.findIndex((m) => m.role !== "note");
    if (first >= 0) sent[first] = { ...sent[first], content: pepDroppedLine(dropped, writtenBefore(s)) + "\n" + sent[first].content };
  }
  return { messages: sent, dropped };
}
