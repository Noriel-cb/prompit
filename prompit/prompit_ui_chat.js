"use strict";
/* ---------------------------- chat rendering ---------------------------- */
/* The FOLD map (per-block remembered toggles) was removed with the accordion:
   one open card, tracked by OPEN_FOLD/OPEN_NODE below, is the whole state. */
/* Line-honest fence scanning. The old regex accepted ANY ``` as a closer, so
   a truncated file block (no closing fence — the reply was cut off) treated
   the OPENER of the following ```continue:``` block as its closer, and from
   there every fence in the message was off by one: whole slabs of code
   rendered as prose. The rules a browser of this transcript actually needs:
   a closer is ``` alone on its line; a fence line WITH info inside an open
   block ends that block (unclosed — truncated, so never offered for review)
   and starts the new one, mirroring exactly what the server did with the
   pair. */
/* A line that is plainly a relative file path (v12.21): the server's
   plainPathLine (prompit_actions.ts), the SAME rule; a test runs both. */
function plainPathLine(line) {
  const s = String(line == null ? "" : line).trim();
  return s.length > 0 && s.length <= 200 && /^[A-Za-z0-9_.\-\/\\]+$/.test(s) && /\.[A-Za-z0-9]{1,8}$/.test(s) &&
    !/^[\/\\]/.test(s) && !/(^|[\/\\])\.\.([\/\\]|$)/.test(s);
}
/* The server's nextLineFileAt, the SAME rule: a bare ```file, a plain path under
   it, and content under that (never an empty block, never a fence next). */
function nextLineFileAt(lines, i) {
  if (!/^\s*`{3,}[ \t]*(?:file:?|write_file)[ \t]*$/i.test(lines[i] || "")) return null;
  const path = lines[i + 1], first = lines[i + 2];
  if (path === undefined || first === undefined || !plainPathLine(path)) return null;
  if (first.trim() === "" || /^\s*`{3,}/.test(first)) return null;
  return path.trim();
}
/* The server's labelledFileInfo (v12.73), the SAME rule and words: ```html:index.html is a file block when the label is
   one word of two or more characters no verb starts with and nothing it names is shown, and the rest is plainly a
   path. The server writes it only
   as a new file; the card cannot know which, so it says so. A test runs both. */
const LABEL_NOT_A_FILE_RE = new RegExp("^(" + ["file", "continue", "patch", "image", "video", "video-info", "edit-video", "audio-info", "edit-audio", "record", "pdf-info", "pdf-read", "pdf-render", "html-to-pdf", "edit-pdf", "speech", "run", "read", "outline", "view", "tool", "list", "move", "copy",
  "delete", "skill", "search", "find", "check", "sandbox", "render", "transcribe", "speak", "meaning", "data-query", "archive-info", "doc-read", "image-info", "edit-image", "render-svg", "diff", "udiff", "output", "console", "terminal", "stdout", "stderr", "log",
  "shell-session", "sh-session"].join("|") + ")", "i");
function labelledFileInfo(info) {
  const m = /^([A-Za-z][A-Za-z0-9+#_-]{1,23}):(.+)$/.exec(String(info == null ? "" : info).trim());
  if (!m || LABEL_NOT_A_FILE_RE.test(m[1])) return null;
  const rel = m[2].trim();
  return plainPathLine(rel) ? { label: m[1], rel } : null;
}

/* A quoted-hunk body, the SAME shape the server's parseHunk accepts (v11.73): <<<< / old lines / ==== / new lines / >>>>,
   four or more of each character, blank lines around it, words after the closer ignored. */
function quotedHunk(body) {
  const all = String(body || "").replace(/\r\n/g, "\n").split("\n");
  let ha = 0, hb = all.length - 1;
  while (ha < all.length && !all[ha].trim()) ha++;
  while (hb > ha && !all[hb].trim()) hb--;
  const rows = all.slice(ha, hb + 1).map((l) => l.trim());
  const isOpen = (l) => /^(?:<{3,}(?:\s+\S.*)?|<<)$/.test(l || "");
  const isMid = (l) => /^={3,}(?:\s+\S.*)?$/.test(l || "");
  const isClose = (l) => /^(?:>{3,}(?:\s+\S.*)?|>>)$/.test(l || "");
  const mid = rows.findIndex((l, i) => i > 0 && isMid(l));
  const close = mid === -1 ? -1 : rows.findIndex((l, i) => i > mid && isClose(l));
  return rows.length > 0 && isOpen(rows[0]) && mid !== -1 && close !== -1
    && rows.slice(1, mid).some((l) => l);          // a find to anchor on, as parseHunk requires
}

/* Next version: a ```patch: opener GLUED after prose on its line ("...before the module.```patch:index.html"), which the
   server's parseActions takes only over a quoted hunk, its body running to the first ``` after it (anywhere, as the
   server's match ends) or to the end. `{ prose, info }`, or null. The same rule, so the card and the disk agree. */
function gluedPatchAt(lines, i) {
  const ln = lines[i] == null ? "" : lines[i];
  const g = ln.includes("```patch:") ? /^(.*[^`\s])[ \t]*```(patch:[^\n`]+)$/.exec(ln) : null;
  if (!g) return null;
  // Only up to the next ``` (each glued opener holds one), so many openers cost no more than their lines.
  const body = [];
  for (let k = i + 1; k < lines.length; k++) {
    const at = lines[k].indexOf("```");
    if (at !== -1) { body.push(lines[k].slice(0, at)); break; }
    body.push(lines[k]);
  }
  return quotedHunk(body.join("\n")) ? { prose: g[1], info: g[2].trim() } : null;
}

function scanFences(content, finished = false, stray = null) {
  const segs = [];
  const lines = String(content).split("\n");
  let text = [];
  let cur = null;
  // A lone, unlabelled ``` that never closes in a FINISHED message is a
  // stray, not a block (v11.39). The server opens nothing on a bare fence
  // (only file:/continue: are extracted by fence; every other verb is
  // matched by its own header), so it parsed and RAN every action after the
  // stray while the display had swallowed them all into one "still
  // arriving" card. Seen in test 1.3: a patch, a read and a ranged patch
  // hidden behind one extra ``` the model left after a code sample. The
  // stray line is dropped and the scan goes on again from that line.
  // v12.75 (review g6 G3): it used to start again from line 0, once per stray,
  // so a message with thousands of them took the square of its length (the
  // review: 4000 strays in 137 KB, 18.8 s; measured here: 2000 in 70 KB, 2.5 s,
  // and 4000 in 140 KB ran V8 out of memory under Deno; now about 9 ms). A bare
  // block remembers what it found when it
  // opened (the segments so far and the text not yet flushed); dropping it puts
  // that back and resumes at its line, which is exactly the state a scan from
  // line 0 reaches there (the lines before it never depended on it, and the
  // lookaheads read the raw lines, strays included). Never while streaming:
  // a bare ```js being typed is genuinely arriving.
  const strays = stray || new Set();
  const flushText = () => { if (text.length) { segs.push({ type: "text", text: text.join("\n") }); text = []; } };
  const closeCur = (closed) => {
    if (!cur) return;
    // Next version: `at`, the line the block opens on, and `head`, that line as written, so an outcome kept for the block
    // (ActOutcome) is drawn on it by position (actsForPiece).
    segs.push({ type: "code", info: cur.info, body: cur.body.length ? cur.body.join("\n") + "\n" : "", closed, at: cur.at, head: lines[cur.at].trim() });
    cur = null;
  };
  // Drop the open bare block as a stray: the segments and the pending text go back to what they were just before it
  // opened (flushText never changes the array it flushed, it starts a new one), and the line it opened on is returned.
  const unstray = () => {
    strays.add(cur.at);
    segs.length = cur.pre.segs; text = cur.pre.text;
    const at = cur.at;
    cur = null;
    return at;
  };
  // A fence line's info is a single token (```js, ```patch:a.js:1-4) or a
  // known verb whose argument may contain spaces (file:/patch:/continue:).
  // Models also GLUE narration onto a closing fence — "```Patching the
  // rotation matrices:" — and that is a CLOSER plus a prose line, not a new
  // block: reading it as an opener put whole sentences into block headers
  // and swallowed the paragraphs after them.
  //
  // FENCE LENGTH matters (v11.5, matching the server): a block opened with
  // four or more backticks — ````file:DESIGN.md, for a markdown file whose
  // content contains ``` fences of its own — is closed only by a bare fence
  // of AT LEAST the opening length. Shorter fence lines inside it are BODY,
  // which is the whole point: the doc's own examples stop chopping the block.
  // `move`/`copy` with words after them too (v12.4): the server reads any fence line
  // STARTING with lowercase move or copy as that command (parseActions), and
  // `copy replace` is the form PROMPIT's own regression note teaches. The chat read it
  // as a closer plus prose while the server ran it, 39 times on test 1.9.1.
  const fenceInfo = (s) => s === "" || !/\s/.test(s) || /^(file:|patch:|continue:)/i.test(s) || /^(move|copy)/.test(s);
  // Next version: and every other verb the server reads with words after it (parseActions takes `verb[^`\n]*`, lowercase,
  // at the start of the line): ```image:<path> 1280x720 and ```video:<path> 1280x736 6s, as PROMPIT itself writes a
  // make_image or make_video call, were drawn as prose and a stray "shown, not run" while the server made them. Never
  // inside a file block: there the server's extractFileFences reads such a line as the file's closer with prose after
  // it (three backticks) or as body (four or more), and the rules below go on doing the same.
  const verbInfo = (s) => /^(run|read|outline|view|transcribe|speak|tool|list|delete|skill|search|find|meaning|check|sandbox|render-svg:|render|data-query:|archive-info:|doc-read:|image-info:|edit-image:|audio-info:|edit-audio:|image:|video:|video-info:|edit-video:|record:|pdf-info:|pdf-read:|pdf-render:|html-to-pdf:|edit-pdf:|speech:)/.test(s);
  // A bare ``` at depth zero inside a three-backtick file block: the file's
  // closer, or the opener of an unlabelled inner block? The server's
  // bareFenceOpensInner answers by lookahead (next bare fence with no blank
  // line and no labelled fence between) and this is the same rule, so the
  // chat and the disk agree about where the file ends.
  const bareOpensInner = (at) => {
    for (let k = at + 1; k < lines.length; k++) {
      const f = /^\s*(`{3,})([^`\n]*?)\s*$/.exec(lines[k]);
      if (f) return f[2].trim() === "" && k > at + 1;
      if (lines[k].trim() === "") return false;
    }
    return false;
  };
  // The server's nextLinePatchAt, kept inside scanFences (like bareOpensInner) so standalone scanFences checks stay self-contained.
  const nextLinePatchAt = (i) => {
    const fm = /^\s*(`{3,})[ \t]*patch:?[ \t]*$/i.exec(lines[i] || "");
    if (!fm) return null;
    const raw = String(lines[i + 1] == null ? "" : lines[i + 1]).trim();
    if (!raw) return null;
    let target = null;
    if (plainPathLine(raw)) target = raw;
    else {
      const pm = /^(.*\S)\s*:\s*(\d+)(?:\s*-\s*(\d+))?$/.exec(raw);
      if (pm) {
        const from = Number(pm[2]), to = pm[3] === undefined ? from : Number(pm[3]);
        if (from >= 1 && to >= from && plainPathLine(pm[1].trim())) target = raw;
      }
    }
    if (!target) return null;
    const first = lines[i + 2];
    if (first === undefined || /^\s*`{3,}/.test(first)) return null;
    const openLen = fm[1].length;
    const bodyLines = [];
    let closed = false;
    for (let k = i + 2; k < lines.length; k++) {
      const cf = /^\s*(`{3,})([^`\n]*)$/.exec(lines[k]);
      if (cf && (openLen >= 4 ? (cf[1].length >= openLen && cf[2].trim() === "") : cf[2].trim() === "")) { closed = true; break; }
      bodyLines.push(lines[k]);
    }
    if (!closed) return null;
    const body = bodyLines.join("\n");
    if (/:\s*\d+(?:\s*-\s*\d+)?$/.test(target)) return body.trim() ? target : null;
    return quotedHunk(body) ? target : null;
  };
  // One step past the last line: where a bare block still open in a finished message is dropped (see above).
  for (let li = 0; li <= lines.length; li++) {
    if (li === lines.length) {
      if (cur && finished && cur.info === "" && !cur.isFile) { li = unstray(); continue; }
      break;
    }
    const ln = lines[li];
    const m = strays.has(li) ? null : /^\s*(`{3,})([^`\n]*?)\s*$/.exec(ln);
    if (strays.has(li)) continue;                 // a stray fence line: shown as nothing
    // Next version: a glued ```patch: opener (gluedPatchAt) opens a patch block where the server reads one: its prose
    // stays prose, and it interrupts an open block as a labelled fence line does. Never inside a file block, which the
    // server masks before it reads any patch.
    const glued = m || (cur && cur.isFile) ? null : gluedPatchAt(lines, li);
    if (glued) {
      if (cur && finished && cur.info === "") { li = unstray(); continue; }
      // A patch it interrupts ran on the server up to this line when its body is a whole hunk (its words after >>>> are
      // ignored), so it is drawn finished; anything else it interrupts never closed.
      if (cur) { cur.body.push(glued.prose); closeCur(/^patch:/.test(cur.info) && quotedHunk(cur.body.join("\n"))); } else text.push(glued.prose);
      flushText();
      cur = { info: glued.info, body: [], len: 3, isFile: false, depth: 0, at: li };
      continue;
    }
    if (m) {
      // Length matters ONLY when OPENING a file:/continue: block — the two
      // verbs the SERVER extracts by fence length. Giving any ````js the same
      // treatment would render an inner ```run as inert body while the server
      // executed it: display and execution must never disagree about what is
      // a block. The RAW count still decides body-vs-closer inside one.
      const rawLen = m[1].length;
      let info = m[2].trim();
      // A bare ```file with a plain path on the line under it (v12.21) is
      // written by the server as ```file:<path> (extractFileFences), so it is
      // drawn as one, the path line taken out of the body as the server does.
      const below = cur && cur.isFile ? null : nextLineFileAt(lines, li);
      let pathBelow = below !== null;
      if (pathBelow) info = "file:" + below;
      // Bare ```patch / ```patch: with a plain path (or path:from-to) on the next line (the server's nextLinePatchAt).
      else if (!(cur && cur.isFile)) {
        const pb = nextLinePatchAt(li);
        if (pb !== null) { info = "patch:" + pb; pathBelow = true; }
      }
      // v12.101: and ```html: with nothing after the colon and its path on the next line (the server's
      // labelledNextLineAt, the same rule): the label and the path read together by labelledFileInfo, content under them.
      if (!pathBelow && !(cur && cur.isFile) && /^[A-Za-z][A-Za-z0-9+#_-]{1,23}:$/.test(info)) {
        const p = lines[li + 1], first = lines[li + 2];
        const lab = p !== undefined && first !== undefined && plainPathLine(p) && first.trim() !== "" && !/^\s*`{3,}/.test(first)
          ? labelledFileInfo(info + p.trim()) : null;
        if (lab) { info = lab.label + ":" + lab.rel; pathBelow = true; }
      }
      // Next version: a space between the backticks and the label (``` run, ``` image:a.png) is no verb to the server,
      // whose regexes read the label straight after the backticks: nothing runs, and nothing is written as a file. The
      // block keeps its place, and its info keeps one leading space, so actionPhrase and patchCode draw it as the
      // ordinary block it is. Only the two next-line forms above allow the space, as the server's do.
      const spaced = !pathBelow && info !== "" && /^\s/.test(m[2]);
      const isFile = !spaced && (/^(file|continue):/i.test(info) || labelledFileInfo(info) !== null);
      const open = spaced ? " " + info : info;
      const len = isFile ? rawLen : 3;
      if (cur && cur.isFile && cur.len >= 4 && rawLen < cur.len) { cur.body.push(ln); continue; }   // inner fence: body
      // A THREE-backtick file block NESTS (v11.26, matching the server's
      // extractFileFences): an inner fence with a single-token info opens a
      // level, a bare fence pops one, and only a fence at depth zero closes
      // the file. Models keep writing three backticks around documents that
      // contain fences; the DESIGN.md chopped at its first ```js was one.
      if (cur && cur.isFile && cur.len === 3) {
        const nests = info !== "" && (!/\s/.test(info) || /^(file:|patch:|continue:)/i.test(info));
        if (nests) { cur.depth++; cur.body.push(ln); continue; }
        if (cur.depth > 0) { cur.depth--; cur.body.push(ln); continue; }
        if (!info && bareOpensInner(li)) { cur.depth++; cur.body.push(ln); continue; }
      }
      if (fenceInfo(info) || (!(cur && cur.isFile) && verbInfo(info))) {
        if (!cur) { const pre = { segs: segs.length, text }; flushText(); cur = { info: open, body: [], len, isFile, depth: 0, at: li, pre }; }
        else if (!info) closeCur(true);
        else {
          // A bare block that a LABELLED fence interrupts never closed: in a
          // finished message that opener was a stray (see above), and the
          // lines it swallowed are prose.
          if (finished && cur.info === "" && !cur.isFile) { li = unstray(); continue; }
          closeCur(false); cur = { info: open, body: [], len, isFile, depth: 0, at: li };
        }
        if (pathBelow && cur && cur.at === li) li++;   // the path line is the header, not body
      } else if (cur) {
        // Narration glued to the closer: the fence closes, the words are prose.
        closeCur(true);
        text.push(info);
      } else {
        text.push(info);
      }
    } else if (cur) cur.body.push(ln);
    else text.push(ln);
  }
  // Next version: a patch block left open at the end of a FINISHED message whose body is a complete quoted hunk is run by
  // the server (parseActions), so it is drawn as a finished patch, never "cut off". Three backticks only, or glued: a
  // longer patch fence still needs its closer there.
  const endsHunk = cur && finished && /^patch:/.test(cur.info) && /(?:^\s*|[^`\s][ \t]*)```patch:/.test(lines[cur.at]) &&
    quotedHunk(cur.body.join("\n"));
  if (cur) closeCur(!!endsHunk); else flushText();
  return segs;
}

/* ONE REPLY AT A TIME (v11.99). A Pump run shows every step's reply in
   one message, but the server parsed each reply on its own. Read as one text,
   a block cut off in one step swallowed the fences after it, and live, where
   the replies are joined with nothing between them, a step's closing fence
   ran into the next step's opener on the same line, so blocks that had
   finished long ago read "…writing" (seen on test 1.9, both models).
   `parts` holds where each reply begins: stored by the server when it merges
   the replies into one turn, and marked live at each new request. Checked
   here as well, because a stored value is data. */
function replyPieces(content, parts) {
  const text = String(content || "");
  const ok = Array.isArray(parts) && parts.length > 1 && parts[0] === 0 &&
    parts.every((p, i) => Number.isInteger(p) && p <= text.length && (i === 0 || p > parts[i - 1]));
  if (!ok) return [text];
  const out = [];
  for (let i = 0; i < parts.length; i++) out.push(text.slice(parts[i], i + 1 < parts.length ? parts[i + 1] : text.length));
  return out;
}
/** A NEW REQUEST starts here: the next tokens are a new reply. Called on
 *  THINK_BUDGET, which the server sends before every request. Remembers where
 *  this reply began, so a retry can drop only its own abandoned fragment. */
function markReplyStart(msg) {
  const at = (msg.content || "").length;
  const parts = Array.isArray(msg.parts) && msg.parts.length ? msg.parts : [0];
  if (at > parts[parts.length - 1]) parts.push(at);
  msg.parts = parts;
  msg.replyAt = { content: at, think: (msg.think || "").length };
}
/** STREAM_RESET: the engine went away mid-reply and the step starts over. Only
 *  THIS reply's fragment goes; the steps before it stay. (It used to empty the
 *  whole message, which in a loop run was every step since the run began.) */
function dropReplyFragment(msg) {
  const r = msg.replyAt || { content: 0, think: 0 };
  msg.content = (msg.content || "").slice(0, r.content);
  msg.think = (msg.think || "").slice(0, r.think);
  if (Array.isArray(msg.parts)) msg.parts = msg.parts.filter((p) => p <= r.content);
}

function inlineText(text) {
  // Escape first, then re-introduce only inline code. Nothing else is markup.
  // Quotes are escaped too: this string is only ever placed as element content
  // today, but escaping them costs nothing and removes the whole class of bug
  // if it is ever interpolated into an attribute.
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return esc.replace(/`([^`\n]+)`/g, '<span class="inline">$1</span>');
}

/** How many lines a block holds, for the collapsed summary. */
function lineCount(text) { return text ? text.replace(/\n$/, "").split("\n").length : 0; }
function lineLabel(text) { const n = lineCount(text); return n + (n === 1 ? " line" : " lines"); }

/** ONE card open at a time, and only ever by the reader's click.
 *
 *  The old rule ("open while streaming, collapsed once finished") meant every
 *  arriving action block popped open in a loop run — a read, a write, a
 *  sandbox result, each one expanding under the reader. The operator's rule
 *  replaces it: everything folds by default, clicking a folded card opens
 *  exactly it (closing whichever was open), and clicking anywhere on an open
 *  card — minus its buttons and minus a text selection in progress — closes
 *  it. OPEN_FOLD is the key of the one open card, so a full re-render
 *  restores it; OPEN_NODE is the live node, so opening one can close the
 *  previous without a repaint of everything else. */
let OPEN_FOLD = null;
let OPEN_NODE = null;
/* A card INSIDE an action group folds against its own group, not the global
   accordion — otherwise opening a read inside an open group would fold the
   group around it. One open child per group, keyed by the group's fold key;
   an entry survives the group being closed, so reopening a group restores
   the child the reader had open. */
const GRP_OPEN = new Map();
/* Next version: PROMPIT's cards the reader opened (pgSync), keyed "<folder id>#<sequence number of the card's first
   message>", each to the sequence number of its last message, so a card whose first message leaves the top keeps its
   state (moveKeys). Page only, for the life of the page; a chat loaded afresh forgets its folder's (chatFresh). */
const PG_OPEN = new Map();
function setOpenFold(box, key) {
  if (OPEN_NODE && OPEN_NODE !== box) OPEN_NODE.classList.add("fold");
  OPEN_NODE = box;
  OPEN_FOLD = key || null;
  box.classList.remove("fold");
}
function closeOpenFold(box) {
  box.classList.add("fold");
  if (OPEN_NODE === box) { OPEN_NODE = null; OPEN_FOLD = null; }
}
function bindFold(head, box, key, onOpen) {
  // The header EXPANDS a folded card. stopPropagation, or the box handler
  // below would see an already-open card and close it in the same click.
  // onOpen runs after the reader's own expand and nowhere else: not on a
  // redraw, not on close (v12.1, the THINKING card's jump to its end).
  head.onclick = (ev) => {
    if (ev.target.closest(".acts, button, a")) return;
    if (!box.classList.contains("fold")) return;   // closing is the box's job
    ev.stopPropagation();
    if (box.__grpKey) {
      // Entries hold NODES, and stale ones (a cleared chat, a re-rendered
      // transcript) would keep detached DOM reachable for ever. Bounded: past
      // a size no reader reaches by hand, the remembered-open state is the
      // cheap thing to lose and the memory is not.
      if (GRP_OPEN.size > 200) GRP_OPEN.clear();
      const cur = GRP_OPEN.get(box.__grpKey);
      if (cur && cur.node !== box && cur.node.isConnected) cur.node.classList.add("fold");
      GRP_OPEN.set(box.__grpKey, { key, node: box });
      box.classList.remove("fold");
    } else setOpenFold(box, key);
    head.title = "Click to collapse";
    if (onOpen) onOpen();
  };
  // Anywhere on an OPEN card closes it — except its buttons, and except when
  // the reader is selecting text to copy.
  box.onclick = (ev) => {
    if (box.classList.contains("fold")) return;
    if (ev.target.closest(".acts, button, a")) return;
    if (String(getSelection())) return;
    if (box.__grpKey) {
      ev.stopPropagation();   // closing a child must not also close its group
      box.classList.add("fold");
      const cur = GRP_OPEN.get(box.__grpKey);
      if (cur && cur.node === box) GRP_OPEN.delete(box.__grpKey);
    } else closeOpenFold(box);
    head.title = "Click to expand";
  };
}
function applyFoldDefault(box, key, _streaming) {
  // Folded unless it IS the one open card. Streaming no longer opens
  // anything: expansion belongs to the reader alone.
  if (box.__grpKey) {
    const cur = GRP_OPEN.get(box.__grpKey);
    const open = !!key && !!cur && cur.key === key;
    box.classList.toggle("fold", !open);
    if (open) cur.node = box;
    return;
  }
  const open = !!key && key === OPEN_FOLD;
  box.classList.toggle("fold", !open);
  if (open) OPEN_NODE = box;
}

/* ------------------------------ think block ------------------------------ */
function buildThink(spec) {
  // The model's reasoning. Shown plainly and dimly, above the answer, so a long
  // think is visibly WORK rather than a frozen screen. Never sent back to the
  // model, never stored.
  const box = document.createElement("div");
  box.className = "think";
  const tag = document.createElement("div");
  tag.className = "thinktag";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  tag.appendChild(mark);
  tag.appendChild(document.createTextNode("THINKING"));
  const sum = document.createElement("span");
  // blocksum, NOT foldsum: the mission card already owns .foldsum and styles it
  // display:none until the card is folded, so every line count here was
  // invisible from the moment it shipped.
  sum.className = "blocksum";
  tag.appendChild(sum);
  box.appendChild(tag);
  const body = document.createElement("div");
  box.appendChild(body);
  bindFold(tag, box, spec.key, () => showThinkEnd(box));
  box.__tag = tag; box.__sum = sum; box.__body = body;
  patchThink(box, spec);
  return box;
}
/* An expanded THINKING card opens at its LAST line (v12.1, the operator's
 * choice): reasoning runs to thousands of lines and the newest is the part
 * being read, so opening at the top meant scrolling past all of it. The card
 * keeps its full length; the view it sits in (the chat, or TRANSCRIPTS)
 * scrolls so the card's end sits just above the bottom of that view. Nothing
 * moves when the end is already in view. Re-reading the chat's follow state
 * straight away means a redraw cannot haul the view back to the bottom. */
function showThinkEnd(box) {
  let host = box.parentElement;
  while (host && !/(auto|scroll)/.test(getComputedStyle(host).overflowY)) host = host.parentElement;
  if (!host) return;
  const below = box.getBoundingClientRect().bottom - host.getBoundingClientRect().bottom + 16;
  if (below <= 0) return;
  host.scrollTop += below;
  if (host === $("stream")) onStreamScroll();
}
function patchThink(box, spec) {
  box.classList.toggle("live", spec.streaming);
  applyFoldDefault(box, spec.key, spec.streaming);
  // LINES, deliberately not tokens. A token figure here would be a second,
  // slightly different number for the same thing as the "(N thinking)" in the
  // OUT pill — four disagreeing counts on one screen is exactly what that pill
  // was consolidated to fix. Lines read as "how big is this" rather than as a
  // rival measurement.
  if (box.__text !== spec.think) {
    const prev = box.__text || "";
    // Reasoning only ever GROWS while it streams. Anything else (a retry's
    // reset, another message in this node) is drawn again from the start.
    const grows = !!box.__chunks && spec.think.length > prev.length && spec.think.startsWith(prev);
    if (!grows) { box.__body.textContent = ""; box.__chunks = []; box.__tailLines = 0; box.__nl = 0; }
    thinkAppend(box, grows ? spec.think.slice(prev.length) : spec.think);
    box.__sum.textContent = thinkLineLabel(box.__nl, spec.think);
    box.__text = spec.think;
  }
  box.__tag.title = "Click to " + (box.classList.contains("fold") ? "expand" : "collapse");
}

/* The reasoning is laid out in FINISHED CHUNKS of THINK_CHUNK_LINES lines, and
 * only the last chunk grows (v11.92). Replacing the whole text on every token
 * made the browser lay out every line again. Measured on a scratch copy with
 * the card open, one redraw cost a median 13.4 ms at 200 KB of reasoning and
 * 33.5 ms at 500 KB (worst 66): at a few dozen tokens a second, a long think
 * froze the page. Appending to one text node did not help (13.9 / 32.5 ms),
 * because the block is still laid out whole. A chunk that is finished is never
 * laid out again: 1.2 ms at either size. Chunks end on a line end and inherit
 * the card's white-space, so the text on screen is the same text. */
const THINK_CHUNK_LINES = 200;
function thinkAppend(box, add) {
  while (add) {
    let tail = box.__chunks[box.__chunks.length - 1];
    if (!tail || box.__tailLines >= THINK_CHUNK_LINES) {
      tail = document.createElement("div");
      tail.appendChild(document.createTextNode(""));
      box.__body.appendChild(tail);
      box.__chunks.push(tail);
      box.__tailLines = 0;
    }
    // Up to the line end that fills this chunk, or all of it.
    let take = add.length, n = 0;
    for (let i = add.indexOf("\n"); i !== -1; i = add.indexOf("\n", i + 1)) {
      n++;
      if (box.__tailLines + n >= THINK_CHUNK_LINES) { take = i + 1; break; }
    }
    tail.firstChild.appendData(add.slice(0, take));
    box.__tailLines += n;
    box.__nl += n;
    add = add.slice(take);
  }
}
/* ----------------------------- working notes ----------------------------- */
/** Next version: a stretch of a work reply's paragraphs, folded (renderBody). The THINKING card's structure, classes and
 *  fold, with its own label, because this is the reply and PROMPIT acts on it; `notes` is the one class that differs.
 *  The paragraphs are reconciled into its body as an action group's cards are, so a reply still arriving reuses them. */
function buildNotes(spec) {
  const box = document.createElement("div");
  box.className = "think notes";
  const tag = document.createElement("div");
  tag.className = "thinktag";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  tag.appendChild(mark);
  tag.appendChild(document.createTextNode("WORKING NOTES"));
  const sum = document.createElement("span");
  sum.className = "blocksum";
  tag.appendChild(sum);
  box.appendChild(tag);
  const body = document.createElement("div");
  box.appendChild(body);
  bindFold(tag, box, spec.key);
  box.__tag = tag; box.__sum = sum; box.__body = body;
  patchNotes(box, spec);
  return box;
}
function patchNotes(box, spec) {
  applyFoldDefault(box, spec.key, false);
  const label = spec.lines + (spec.lines === 1 ? " line" : " lines");
  if (box.__sumText !== label) { box.__sum.textContent = label; box.__sumText = label; }
  reconcile(box.__body, spec.items);
  box.__tag.title = "Click to " + (box.classList.contains("fold") ? "expand" : "collapse");
}

/* ----------------------------- handoff note ----------------------------- */
/** Next version: a reply that is a handoff note (renderBody, handoffNoteOf), folded. The THINKING card's structure,
 *  classes and fold, and the note as plain text; `handoff` is the one class that differs. Opened, it reads from its first
 *  line (no jump to the end, unlike THINKING). Pump: Handoff note drawn like the Compacted card: titled as the Compacted
 *  card is, one line in the title's own style ("Handoff note: 2 done, 1 next"), with no separate summary (spec.label). */
function buildHandoff(spec) {
  const box = document.createElement("div");
  box.className = "think handoff";
  const tag = document.createElement("div");
  tag.className = "thinktag";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  tag.appendChild(mark);
  // Next version, PEP COMPACT AT: a compaction note's card is this card under its own title (spec.label).
  const label = document.createTextNode(spec.label || "Handoff note");
  tag.appendChild(label);
  const sum = document.createElement("span");
  sum.className = "blocksum";
  tag.appendChild(sum);
  box.appendChild(tag);
  const body = document.createElement("div");
  box.appendChild(body);
  bindFold(tag, box, spec.key);
  box.__tag = tag; box.__sum = sum; box.__body = body; box.__label = label;
  patchHandoff(box, spec);
  return box;
}
function patchHandoff(box, spec) {
  box.classList.toggle("live", !!spec.streaming);
  box.classList.toggle("mech", !!spec.mech);
  applyFoldDefault(box, spec.key, spec.streaming);
  // Pump: Handoff note drawn like the Compacted card: a note still arriving is titled "Handoff note", and its counts join
  // the title once it is complete, on the same card.
  const label = spec.label || "Handoff note";
  if (box.__label.textContent !== label) box.__label.textContent = label;
  if (box.__sumText !== spec.sum) { sepText(box.__sum, spec.sum); box.__sumText = spec.sum; }
  if (box.__text !== spec.text) { box.__body.textContent = spec.text; box.__text = spec.text; }
  box.__tag.title = "Click to " + (box.classList.contains("fold") ? "expand" : "collapse");
}

/** The text of a note PROMPIT wrote itself (sysLine's `handoff`), as plain text: each list under its heading, the empty
 *  ones left out. */
function handoffListText(h) {
  return [["DONE", h.done], ["NEXT", h.next], ["LEARNED", h.learned], ["BLOCKED", h.blocked]]
    .filter(([, l]) => Array.isArray(l) && l.length)
    .map(([name, l]) => name + "\n" + l.map((x) => "- " + x).join("\n")).join("\n\n");
}

/** Pump: Handoff note drawn like the Compacted card: the title of a note PROMPIT wrote itself (sysLine's `handoff`), its
 *  lists' counts that are not zero in the note's order, DONE's as the run's (its carried first item, DONE_EARLIER_RE's
 *  words, stands for the items it no longer lists). */
function handoffTitleOf(h) {
  const n = (l) => (Array.isArray(l) ? l.length : 0);
  const more = Array.isArray(h.done) ? /^\(and (\d+) earlier item\(s\) done, not listed\)$/.exec(String(h.done[0] || "")) : null;
  const c = { done: more ? n(h.done) - 1 + Number(more[1]) : n(h.done), next: n(h.next), learned: n(h.learned), blocked: n(h.blocked) };
  const counts = ["done", "next", "learned", "blocked"].filter((k) => c[k] > 0).map((k) => c[k] + " " + k).join(", ");
  return "Handoff note" + (counts ? ": " + counts : "");
}

/** lineLabel's count, from a running count of line breaks instead of a split
 *  of the whole text on every token. */
function thinkLineLabel(nl, text) {
  const n = !text ? 0 : text.endsWith("\n") ? nl : nl + 1;
  return n + (n === 1 ? " line" : " lines");
}

/* ------------------------------ reconciler ------------------------------- */
/** Update `container` to hold exactly `specs`, reusing every node it can.
 *
 *  This replaced `container.replaceChildren(fragment)`, which threw away and
 *  rebuilt the WHOLE message on every animation frame. Measured on a message
 *  holding eight finished files: the DOM was discarded on 86 of 88 frames at
 *  16.5ms average and 62ms worst. A mouse press lasts 80-100ms, so the element
 *  you pressed on no longer existed when you released and the browser fired no
 *  click at all — which is why collapsed blocks could not be expanded during a
 *  run. Playwright refused to click them too: "element is not attached to the
 *  DOM".
 *
 *  Reusing nodes also means a finished block is highlighted once instead of
 *  sixty times a second, and the message height never passes through zero, so
 *  the scroll position is never clamped — which is what the old atomic swap was
 *  there to protect and this protects better. */
/** One writer for a prose paragraph. A foreign tool-call paragraph becomes a
 *  quiet line stating the truth — nothing ran — with the raw text in the
 *  tooltip (title is plain text, so no escaping hazard). The class is cleared
 *  both ways: a streaming paragraph can stop or start matching as it grows. */
function paintPara(n, s) {
  if (s.foreign || s.echo) {
    n.className = "ghosttool";
    // The tool-call wording claims only what is true of the TAG (v12.4): a
    // fenced block beside or inside it is drawn as its own card and did run,
    // so "nothing ran" for the reply was false and matched the server's
    // equally false note (test 1.9.2).
    n.textContent = s.echo ? "the model repeated one of PROMPIT's own notes; not part of the reply"
      : /^\s*<\/?(?:think|thinking|reasoning)>\s*$/i.test(s.text)
      ? "a stray thinking tag from the model; nothing ran"
      : "a tool-call tag from the model; PROMPIT ignores it, and nothing only inside it runs";
    n.title = s.text;
  } else {
    n.className = "";
    n.removeAttribute("title");
    n.innerHTML = inlineText(s.text);
  }
}

const RENDERERS = {
  think: { build: buildThink, patch: patchThink },
  code:  { build: buildCode,  patch: patchCode },
  agrp:  { build: buildGrp,   patch: patchGrp },
  livetool: { build: buildLiveTool, patch: patchLiveTool },
  notes: { build: buildNotes, patch: patchNotes },
  handoff: { build: buildHandoff, patch: patchHandoff },
  para:  {
    build: (s) => { const p = document.createElement("p"); paintPara(p, s); return p; },
    patch: (n, s) => { paintPara(n, s); },
  },
};

/** The live end-of-message marker, which is the face.
 *
 *  It is deliberately NOT one of the specs. As a spec its index moved every
 *  time a paragraph was appended, so reconcile would replace the node — which
 *  was free for a blinking bar but would restart the face's animation from its
 *  first frame at every paragraph break. Held on the container instead, created
 *  once, and never moved: reconcile inserts new nodes BEFORE it. */
function ensureCaret(container, streaming, withFace) {
  const cur = container.__caret && container.__caret.parentNode === container ? container.__caret : null;
  if (!streaming) { if (cur) cur.remove(); container.__caret = null; return; }
  // The kind can change mid-message: a reply that starts as plain prose and
  // then opens a file gains a work line, and the face moves up to it.
  if (cur && cur.dataset.kind === (withFace ? "face" : "bar")) return;
  if (cur) cur.remove();
  const c = document.createElement("span");
  c.className = "caret";
  c.dataset.kind = withFace ? "face" : "bar";
  if (withFace) {
    const face = document.createElement("span");
    face.className = "facehost";
    const label = document.createElement("i");
    label.className = "caretlabel";
    c.appendChild(face); c.appendChild(label);
    c.__face = face; c.__label = label;
    container.__caret = c;
    container.appendChild(c);
    facePaint(face);
    syncCaretLabel();
    return;
  }
  const bar = document.createElement("i");
  bar.className = "bar";
  c.appendChild(bar);
  container.__caret = c;
  container.appendChild(c);
}

/** The words beside the face at the live end of the message.
 *
 *  Taken from the ACTIVE tab's status — the very string the review pane shows —
 *  rather than from a second table of phrases. Two hand-written descriptions of
 *  one activity is two things that can disagree, which is the mistake the token
 *  counters were consolidated to fix. */
/** Write a phrase, with its trailing ellipsis as three animating characters.
 *
 *  The dots are their own elements so they can fade on their own; they are
 *  fixed width and animate opacity only, so the sentence beside them never
 *  reflows and the row never jitters. One painter, used by the chat line and by
 *  the review pane, so the two cannot drift apart. */
function paintPhrase(el, text) {
  if (!el) return;
  const s = String(text || "");
  const body = s.replace(/\s*(?:…|\.\.\.)\s*$/, "");
  const dotted = body !== s;
  if (el.dataset.phrase === s) return;         // already showing exactly this
  el.dataset.phrase = s;
  el.textContent = body;
  if (!dotted) return;
  const d = document.createElement("span");
  d.className = "dots";
  for (let i = 0; i < 3; i++) { const i2 = document.createElement("i"); i2.textContent = "."; d.appendChild(i2); }
  el.appendChild(d);
}

function syncCaretLabel() {
  const t = AT();
  const text = t && t.running ? (t.status || "") : "";
  // A run report line (a "● " step: "cycle 2, step 3", "cycle 2 filled with about ...") is drawn grey; the live phrases
  // (thinking..., sent, waiting on the model...) keep the accent.
  const report = !!(text && t.statusStep);
  for (const c of document.querySelectorAll("#stream .caret")) if (c.__label) { paintPhrase(c.__label, text); c.__label.classList.toggle("report", report); }
}

function reconcile(container, specs) {
  // The caret is not a spec and must survive both the index walk and the trim.
  const tail = container.__caret && container.__caret.parentNode === container ? container.__caret : null;
  const kids = [];
  for (const n of container.children) if (n !== tail) kids.push(n);
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const r = RENDERERS[spec.kind];
    const cur = kids[i];
    // Same kind AND same identity: keep the live node, patch what changed. The
    // identity check is what stops a paragraph turning into a code block in
    // place when content shifts.
    if (cur && cur.__kind === spec.kind && cur.__id === spec.id) { r.patch(cur, spec); continue; }
    const node = r.build(spec);
    node.__kind = spec.kind; node.__id = spec.id;
    if (cur) container.replaceChild(node, cur);
    else container.insertBefore(node, tail);   // null === append
  }
  for (let j = kids.length - 1; j >= specs.length; j--) kids[j].remove();
}

/* EACH CARD SAYS WHAT HAPPENED (next version). The server keeps, with each reply, what became of every item of its action
   blocks (ActOutcome in prompit_actions.ts): done, refused, held, unchanged or not run, with PROMPIT's reason. One list
   per reply, in the order of `parts`. An outcome is drawn on the block that opens on its line (`at`) when that line still
   reads as it did (`head`); anything else draws the card as before, and so does a reply with no outcomes at all. */
const ACT_HEAD_CHARS = 120;
const ACT_OUTCOME_WORDS = ["done", "refused", "held", "unchanged", "not run"];
/** The server's capText: a line cut to `n` characters with an ellipsis, never splitting a surrogate pair. */
function actCap(s, n) {
  if (s.length <= n) return s;
  let end = n - 1;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end) + "…";
}
/** The outcomes kept for reply `pi` of `n`, or none. A list longer than the replies drawn belongs to other offsets. */
function actsForPiece(acts, pi, n) {
  if (!Array.isArray(acts) || acts.length > n) return [];
  return Array.isArray(acts[pi]) ? acts[pi] : [];
}
/** The outcomes of one block (a scanFences code segment), by its position and its opening line. */
function outsFor(list, seg) {
  if (!list.length || typeof seg.at !== "number") return [];
  const head = actCap(String(seg.head || ""), ACT_HEAD_CHARS);
  return list.filter((o) => o && o.at === seg.at && o.head === head && ACT_OUTCOME_WORDS.includes(o.o));
}
/** PROMPIT's reason, as the model was told it, without the brackets the model's line is written in. */
function actWhy(why) { return String(why || "").trim().replace(/^\[([\s\S]*)\]$/, "$1"); }
/** An action's words once its items' outcomes are known. Every item done: the verb as before. Otherwise the verb is the
 *  first item that was not done, with how many items had that outcome and its reason (first line), and the title lists
 *  every item's outcome, so a second refusal for another reason is never hidden. Text only: the caller sets textContent. */
function outcomeAct(act, outs) {
  const title = outs.map((o, k) => (outs.length > 1 ? (k + 1) + ". " : "") + (o.o === "done" ? act.verb : o.o)
    + (o.o !== "done" && o.why ? ": " + actWhy(o.why) : "")).join("\n");
  const first = outs.find((o) => o.o !== "done");
  if (!first) return outs.length > 1 ? Object.assign({}, act, { title }) : act;
  const count = outs.length > 1 ? outs.filter((o) => o.o === first.o).length + " of " + outs.length : "";
  const why = actWhy(first.why).split("\n")[0];
  // meta as parts (sepText): the reason can quote a path, so only the separator after the count is green.
  return Object.assign({}, act, { verb: first.o, meta: [count, why].filter(Boolean), title, outcome: first.o });
}
/** A live ACTION_OUTCOMES frame: the outcomes of the reply now streaming in `msg`, kept as the stored turn keeps them (one
 *  list per reply of `parts`). */
function noteActOutcomes(msg, list) {
  if (!msg || !Array.isArray(list)) return false;
  const parts = Array.isArray(msg.parts) && msg.parts.length ? msg.parts : [0];
  const idx = parts.lastIndexOf(msg.replyAt ? msg.replyAt.content : 0);
  if (idx < 0) return false;
  const acts = Array.isArray(msg.acts) ? msg.acts.slice() : [];
  while (acts.length < idx) acts.push([]);
  acts[idx] = list;
  msg.acts = acts;
  return true;
}

/* LINE COUNTS (next version). A write PROMPIT made keeps, on its item's outcome, the lines it added and removed and, for
   this page only, the changed stretches (`d`, ActDiff in prompit_actions.ts): one string a row, its first character "-"
   removed, "+" added, " " unchanged, "~" lines left out. A card draws green +N and red −N beside its note, its group line
   their sums, and an opened card the rows in red and green, the words that differ inside a changed pair stronger. Every
   piece is set as text. A card with none, an old chat's, draws as before. */
/** The one write a block's outcomes describe, when that write was done and its counts are sound; else null. */
function actDiffOf(outs) {
  if (!Array.isArray(outs) || outs.length !== 1 || !outs[0] || outs[0].o !== "done") return null;
  const d = outs[0].d;
  const n = (x) => Number.isSafeInteger(x) && x >= 0;
  if (!d || typeof d !== "object" || !n(d.add) || (d.del !== undefined && !n(d.del))) return null;
  return { add: d.add, del: d.del, rows: Array.isArray(d.rows) ? d.rows.filter((r) => typeof r === "string" && r.length > 0) : null, cut: d.cut === true };
}
/** The words of the counts, as a screen reader says them: "4 lines added, 2 removed". */
function diffSpoken(add, del) {
  return add + (add === 1 ? " line" : " lines") + " added" + (del === undefined ? "" : ", " + del + " removed");
}
/** Fill `el` with +N (and −N when `del` is a number), each in its own span, as text. */
function fillDiffCounts(el, add, del) {
  el.textContent = "";
  const a = document.createElement("span");
  a.className = "dadd";
  a.textContent = "+" + add;
  el.appendChild(a);
  if (del !== undefined) {
    const r = document.createElement("span");
    r.className = "ddel";
    r.textContent = "\u2212" + del;
    el.appendChild(r);
  }
  el.setAttribute("aria-label", diffSpoken(add, del));
  el.title = diffSpoken(add, del);
}
/** Two changed lines as the pieces that differ and the pieces they share, word by word (a longest common run of words,
 *  PROMPIT's own), or null when they are too long to compare. Each side: [text, differs][]. */
function diffWords(a, b, budget) {
  const tok = (s) => s.match(/\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) || [];
  const x = tok(a), y = tok(b);
  if (!x.length || !y.length || x.length * y.length > 40000) return null;
  // The work one view may spend on marking words, in table cells (review of PR #38): past it, lines are drawn plain.
  if (budget) {
    if (budget.cells < x.length * y.length) { budget.cells = 0; return null; }
    budget.cells -= x.length * y.length;
  }
  const w = y.length + 1;
  const L = new Uint16Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  const sa = [], sb = [];
  const push = (side, t, differs) => {
    const last = side[side.length - 1];
    if (last && last[1] === differs) last[0] += t; else side.push([t, differs]);
  };
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { push(sa, x[i++], false); push(sb, y[j++], false); }
    else if (j >= y.length || (i < x.length && L[(i + 1) * w + j] >= L[i * w + j + 1])) push(sa, x[i++], true);
    else push(sb, y[j++], true);
  }
  return [sa, sb];
}
/** How much of two lines' text their word comparison shares, from 0 to 1. */
function diffShare(pair, a, b) {
  let same = 0;
  for (const [t, differs] of pair[0]) if (!differs) same += t.length;
  return a.length + b.length ? (2 * same) / (a.length + b.length) : 1;
}
/** The rows of a write's change as nodes (div.drow: a mark and the line), all text. In a run of removed lines and the run
 *  of added lines right after it, each removed line, in order, is paired with the first added line after the last pair
 *  that shares at least half its text with it, and the two mark the words that differ. */
/** The most table cells one view spends on marking words (diffWords): a few milliseconds. The lines are the model's text,
 *  and a view of 200 long lines that share nothing would otherwise compare each with every later one (review of PR #38). */
const DIFF_WORD_CELLS = 150000;
function buildDiffRows(view, rows, cut) {
  view.textContent = "";
  const words = new Map();
  const budget = { cells: DIFF_WORD_CELLS };
  for (let k = 0; k < rows.length;) {
    if (rows[k][0] !== "-") { k++; continue; }
    let e = k;
    while (e < rows.length && rows[e][0] === "-") e++;
    let f = e;
    while (f < rows.length && rows[f][0] === "+") f++;
    let next = e;
    for (let q = k; q < e && next < f && budget.cells > 0; q++) {
      const a = rows[q].slice(1);
      for (let r = next; r < f; r++) {
        const b = rows[r].slice(1);
        if (budget.cells <= 0) break;
        const pair = diffWords(a, b, budget);
        if (pair && diffShare(pair, a, b) >= 0.5) { words.set(q, pair[0]); words.set(r, pair[1]); next = r + 1; break; }
      }
    }
    k = f;
  }
  const line = (cls, mark, parts) => {
    const r = document.createElement("div");
    r.className = "drow " + cls;
    const m = document.createElement("span");
    m.className = "dmark";
    m.textContent = mark;
    const t = document.createElement("span");
    t.className = "dtext";
    for (const [text, differs] of parts) {
      if (!differs) { t.appendChild(document.createTextNode(text)); continue; }
      const em = document.createElement("span");
      em.className = "dword";
      em.textContent = text;
      t.appendChild(em);
    }
    r.appendChild(m); r.appendChild(t);
    view.appendChild(r);
  };
  rows.forEach((row, k) => {
    const kind = row[0], text = row.slice(1);
    if (kind === "~") line("dgap", "", [["\u22ef", false]]);
    else if (kind === "-") line("ddelrow", "\u2212", words.get(k) || [[text, false]]);
    else if (kind === "+") line("daddrow", "+", words.get(k) || [[text, false]]);
    else line("dctx", "", [[text, false]]);
  });
  if (cut) line("dgap", "", [["the view stops here; the counts above are for the whole write", false]]);
}
/** A card's counts and its red and green view, from its write's change (actDiffOf) or none. Made the first time a card
 *  has one, so an old chat's cards are untouched; redrawn only when the change does. */
function patchDiff(pre, d) {
  const key = d ? JSON.stringify(d) : "";
  if (pre.__dkey === key || (!d && !pre.__dn)) { pre.__dkey = key; return; }
  pre.__dkey = key;
  if (!pre.__dn) {
    pre.__dn = document.createElement("span");
    pre.__dn.className = "diffn";
    pre.firstElementChild.insertBefore(pre.__dn, pre.__acts);
    pre.__dv = document.createElement("div");
    pre.__dv.className = "diffview";
    pre.appendChild(pre.__dv);
  }
  pre.__dn.hidden = !d;
  if (d) fillDiffCounts(pre.__dn, d.add, d.del);
  const rows = d && d.rows && d.rows.length ? d.rows : null;
  pre.classList.toggle("hasdiff", !!rows);
  if (rows) buildDiffRows(pre.__dv, rows, d.cut); else pre.__dv.textContent = "";
}
/** The sums of a group's counted cards, or null when none is counted. −N is shown when any counted write replaced a file. */
function grpDiffTotal(items) {
  let add = 0, del = 0, any = false, replaced = false;
  for (const it of items) {
    if (!it || it.shown || !it.act) continue;
    const d = actDiffOf(it.outs);
    if (!d) continue;
    any = true;
    add += d.add;
    if (d.del !== undefined) { replaced = true; del += d.del; }
  }
  return any ? { add, del: replaced ? del : undefined } : null;
}

/**
 * What the model DID, in the words a reader would use, derived from the fence's
 * own info string. `file:src/x.js` is already "wrote src/x.js"; nothing new has
 * to be sent for this.
 *
 * Returns null for an ordinary code fence — ```js, ```python — which must go on
 * rendering exactly as it always has. A chat answer containing a code sample is
 * not an action, and dressing one up as "ran" would be a lie about what
 * happened.
 *
 * The BODY is passed because three verbs carry their arguments there rather
 * than in the info string: `run` takes the command, and move/copy/delete take
 * their paths on separate lines (§4.3p).
 */
function actionPhrase(info, body) {
  // Next version: a label written after a space (scanFences keeps one) is no verb to the server, so none here.
  if (/^\s/.test(String(info || ""))) return null;
  const s = String(info || "").trim();
  if (!s) return null;
  const firstLine = (n) => String(body || "").split("\n").map((x) => x.trim()).filter(Boolean)[n] || "";
  // A command in PROMPIT's OWN notation (v11.99): the server's notationSlip takes it out
  // before any path is looked up, so it never runs. The same two shapes here, or the chat
  // says "ran" for what the server never ran. A test runs both on the same inputs.
  const slip = (target, takesRange) => {
    const t = String(target || "").trim();
    return /^<[^<>\n]*>$/.test(t) || (!takesRange && /^[^:<>\n]+:\d+(?:-\d+)?$/.test(t));
  };
  const notRun = (target) => ({ verb: "not run (malformed)", target: String(target || "").trim() });
  // v12.5, the server's scriptInvocation and looksLikeCode (prompit_actions.ts), the SAME
  // rules: a script invocation in a run or sandbox block runs as that script in the
  // sandbox, a line of code in a sandbox block runs nothing. A test runs both copies on
  // the same inputs.
  const scriptOf = (line, bare) => {
    const t = String(line || "").trim();
    const path = "[\"']?((?:\\./)?[^\\s\"'&|;<>`$]+\\.(?:js|mjs|ts|mts))[\"']?";
    const cmd = new RegExp("^(?:deno(?:\\s+run)?|node)(?:\\s+--?[A-Za-z][\\w-]*(?:=[^\\s\"'&|;<>`$]*)?)*\\s+" + path + "$", "i");
    const hit = cmd.exec(t) || (bare ? new RegExp("^" + path + "$", "i").exec(t) : null);
    return hit ? hit[1].replace(/^\.\//, "") : null;
  };
  const codeLine = (line) => {
    const t = String(line || "").trim();
    return /^(?:import|export|const|let|var|function|await|return|if|for|while|class)\b/.test(t)
      || /;\s*$/.test(t) || /=>/.test(t) || /\bconsole\./.test(t) || /\brequire\(/.test(t);
  };
  // v12.102, the server's readLineIsCode (prompit_actions.ts), the SAME rule: a later line of a read block that is plainly
  // code, with no reach marker anywhere, is not read; a file name (an extension at the end, none of ( ) { } [ ] ; = , or a
  // quote) never is code. A test runs both copies on the same inputs.
  const readCodeLine = (line) => {
    const t = String(line || "").trim();
    if (!t) return false;
    if (/^[\\/~]/.test(t) || /\\|\/\/|\.\./.test(t) || /(?:^|[^\w$])[a-z]:/i.test(t) || /:\S/.test(t)
      || /(?:^|[^\w$])(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?![\w$])/i.test(t)) return false;
    const named = (x) => /\.[a-z0-9]{1,10}$/i.test(x) && !/[(){}[\];=,'"`]/.test(x);
    const code = (x) => !named(x) && (codeLine(x) || (/\s/.test(x) && /[{};=]/.test(x)) || /^[{}()[\];,]+$/.test(x));
    const n = /^\d+(?::\s*|\s+)/.exec(t);
    if (n) { const rest = t.slice(n[0].length); return rest ? code(rest) : /:$/.test(n[0].trim()); }
    return code(t);
  };
  // A quoted-hunk body, the SAME shape parseHunk accepts (v11.73); shared by the ranged
  // and the rangeless patch header since v12.5.
  const hunkBody = () => quotedHunk(body);
  let m;
  if ((m = /^file:(.+)$/i.exec(s))) return slip(m[1], false) ? notRun(m[1]) : { verb: "wrote", target: m[1].trim(), file: true };
  if ((m = /^continue:(.+)$/i.exec(s))) return slip(m[1], false) ? notRun(m[1]) : { verb: "continued", target: m[1].trim(), file: true };
  // v12.73: written as a file: block would be, but only as a new file; a file already there is held, and said.
  const lab = labelledFileInfo(s);
  if (lab) return { verb: "wrote", target: lab.rel, meta: "a new file only", file: true };
  if ((m = /^patch:(.+?)(?::\d+(?:\s*-\s*\d+)?)?$/.exec(s)) && slip(m[1], true)) return notRun(m[1]);
  // A ranged header over a QUOTED hunk (v12.5) is a text patch, the range only picking
  // among repeats: the server applies it by the quoted text.
  if ((m = /^patch:(.+):(\d+\s*-\s*\d+)$/.exec(s))) {
    if (hunkBody()) return { verb: "patched", target: m[1].trim(), meta: "by text, near lines " + m[2].replace(/\s+/g, ""), file: true };
    return { verb: "patched", target: m[1].trim(), meta: "lines " + m[2].replace(/\s+/g, ""), file: true };
  }
  // A single line number is a one-line patch (v11.18): the server applies it
  // as N-N. Display and execution agree.
  if ((m = /^patch:(.+):(\d+)$/.exec(s))) {
    if (hunkBody()) return { verb: "patched", target: m[1].trim(), meta: "by text, near line " + m[2], file: true };
    return { verb: "patched", target: m[1].trim(), meta: "line " + m[2], file: true };
  }
  // A patch header with no line number at all is still an ATTEMPTED action
  // that the server refused. Rendered as one so it folds into its group
  // instead of standing outside as a plain card and splitting the run.
  if ((m = /^patch:(.+)$/.exec(s))) {
    // A hunk body (<<<< / ==== / >>>>) is a TEXT patch (v11.20), applied by
    // quoting; anything else under a rangeless header is what the server
    // refuses. Display and execution agree.
    // The SAME shape parseHunk accepts (v11.73), or the chat would label a
    // git-style hunk "refused" while the server applied it — display and
    // execution must never disagree about what ran. A test pins the two.
    return hunkBody()
      ? { verb: "patched", target: m[1].trim(), meta: "by text", file: true }
      : { verb: "patch refused (needs a line range or a quoted hunk)", target: m[1].trim(), file: true, parsed: true };
  }
  // Next version: an image or a video to make, read from the fence line as the server's parseActions reads it: the size
  // (and a video's length) only as the LAST words in their own shape, brackets allowed, so a path with a space in it is
  // still the path. Case as the server's: lowercase.
  const sizeTail = (h) => /^(.*\S)\s+[[(<]?(\d{3,4}\s*[x×*]\s*\d{3,4})[\])>]?$/i.exec(h);
  if ((m = /^image:([^`\n]*)$/.exec(s))) {
    const sz = sizeTail(m[1].trim());
    const rel = (sz ? sz[1] : m[1]).trim();
    if (!rel) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(rel, false)) return notRun(rel);
    return sz ? { verb: "made the image", target: rel, meta: sz[2].replace(/\s+/g, ""), media: true } : { verb: "made the image", target: rel, media: true };
  }
  if ((m = /^video:([^`\n]*)$/.exec(s))) {
    let h = m[1].trim(), size = "", secs = "";
    for (let i = 0; i < 2; i++) {
      const sz = size ? null : sizeTail(h);
      if (sz) { size = sz[2].replace(/\s+/g, ""); h = sz[1].trim(); continue; }
      const sec = secs ? null : /^(.*\S)\s+[[(<]?(\d{1,3}(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)[\])>]?$/i.exec(h);
      if (sec) { secs = String(Math.round(Number(sec[2]) * 10) / 10) + " s"; h = sec[1].trim(); continue; }
      break;
    }
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    const meta = [size, secs].filter(Boolean);
    return meta.length ? { verb: "made the video", target: h, meta, media: true } : { verb: "made the video", target: h, media: true };
  }
  // Next version ("Pump: Record a page as a video"): a page to record, its size and length read off the fence line as a
  // video block's are; the page itself is a line in the body, which the card does not name.
  if ((m = /^record:([^`\n]*)$/.exec(s))) {
    let h = m[1].trim(), size = "", secs = "";
    for (let i = 0; i < 2; i++) {
      const sz = size ? null : sizeTail(h);
      if (sz) { size = sz[2].replace(/\s+/g, ""); h = sz[1].trim(); continue; }
      const sec = secs ? null : /^(.*\S)\s+[[(<]?(\d{1,3}(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)[\])>]?$/i.exec(h);
      if (sec) { secs = String(Math.round(Number(sec[2]) * 10) / 10) + " s"; h = sec[1].trim(); continue; }
      break;
    }
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const meta = /\.png$/i.test(h) ? [size].filter(Boolean) : [size, secs].filter(Boolean);
    return meta.length ? { verb: "recorded the page", target: h, meta, media: true } : { verb: "recorded the page", target: h, media: true };
  }
  // The media plan's Wave 2: a PDF inspected, read or drawn; the path on the fence line, as the server reads it, and the
  // lines in the body, which the card does not name.
  // html-to-pdf: a page printed to a PDF. edit-pdf: a new PDF made from one or more.
  if ((m = /^(?:pdf-(info|read|render)|(html-to-pdf)|(edit-pdf)):([^`\n]*)$/.exec(s))) {
    const h = m[4].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    if (m[2]) return { verb: "printed the page to a PDF", target: h };
    if (m[3]) return { verb: "edited the PDF", target: h };
    return m[1] === "render" ? { verb: "drew the PDF", target: h, media: true } : { verb: m[1] === "read" ? "read the PDF" : "looked into the PDF", target: h };
  }
  // The media plan's Wave 3 (3E): a data file asked a question, an archive listed or one entry of it read; the path on the
  // fence line, as the server reads it. A `read:` line names the entry.
  if ((m = /^(data-query|archive-info):([^`\n]*)$/.exec(s))) {
    const h = m[2].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    if (m[1] === "data-query") {
      const lines = String(body || "").split("\n").map((x) => x.trim()).filter(Boolean).length;
      return lines ? { verb: "queried", target: h, meta: lines + " line" + (lines === 1 ? "" : "s") } : { verb: "looked at the shape of", target: h };
    }
    const rd = /^read\s*:\s*(\S.*)$/i.exec(firstLine(0));
    return rd ? { verb: "read", target: rd[1].trim(), meta: "in " + h } : { verb: "looked inside", target: h };
  }
  // The media plan's Wave 3 (3B): what a picture is and hides, looked into.
  if ((m = /^image-info:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    return { verb: "looked into", target: h };
  }
  // The media plan's Wave 3 (3A): a document's text read; a from: line says where in it.
  if ((m = /^doc-read:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const fr = /^from\s*:\s*(\d+)$/i.exec(firstLine(0));
    return fr && fr[1] !== "0" ? { verb: "read", target: h, meta: "from character " + fr[1] } : { verb: "read", target: h };
  }
  // The media plan's Wave 3 (3D): an .svg drawn to the picture or PDF on the fence line; its src: line names the drawing.
  if ((m = /^render-svg:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const src = /^src\s*:\s*(\S.*)$/im.exec(String(body || ""));
    return src ? { verb: "drew", target: h, meta: "from " + src[1].trim(), media: true } : { verb: "drew", target: h, media: true };
  }
  if ((m = /^edit-image:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const src = /^src\s*:\s*(\S.*)$/im.exec(String(body || ""));
    return src ? { verb: "edited the image", target: h, meta: "from " + src[1].trim(), media: true } : { verb: "edited the image", target: h, media: true };
  }
  if ((m = /^audio-info:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    return { verb: "inspected the audio", target: h, media: true };
  }
  if ((m = /^edit-audio:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const src = /^src\s*:\s*(\S.*)$/im.exec(String(body || ""));
    return src ? { verb: "edited the audio", target: h, meta: "from " + src[1].trim(), media: true } : { verb: "edited the audio", target: h, media: true };
  }
  if ((m = /^video-info:([^`\n]*)$/.exec(s))) {
    const h = m[1].trim();
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    return { verb: "inspected the video", target: h, media: true };
  }
  if ((m = /^edit-video:([^`\n]*)$/.exec(s))) {
    let h = m[1].trim(), size = "";
    const sz = sizeTail(h);
    if (sz) { size = sz[2].replace(/\s+/g, ""); h = sz[1].trim(); }
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    return size ? { verb: "edited the video", target: h, meta: size, media: true } : { verb: "edited the video", target: h, media: true };
  }
  if ((m = /^speech:([^`\n]*)$/.exec(s))) {
    let h = m[1].trim(), voice = "", lang = "";
    for (let i = 0; i < 2; i++) {
      const vc = voice ? null : /^(.*\S)\s+[[(<]?(female|male)[\])>]?$/i.exec(h);
      if (vc) { voice = vc[2].toLowerCase(); h = vc[1].trim(); continue; }
      const lg = lang ? null : /^(.*\S)\s+[[(<]?(auto|en|ar|zh|da|nl|fi|fr|de|el|he|it|ja|ko|pl|pt|es|sv|tr)[\])>]?$/i.exec(h);
      if (lg) { lang = lg[2].toLowerCase(); h = lg[1].trim(); continue; }
      break;
    }
    if (!h) return { verb: "not run (the path goes on the fence line)", target: "" };
    if (slip(h, false)) return notRun(h);
    const meta = [voice, lang].filter(Boolean);
    return meta.length ? { verb: "made the speech", target: h, meta, media: true } : { verb: "made the speech", target: h, media: true };
  }
  // Next version: the verb is picked as the server's parseActions picks it: each verb's regex reads its word, lowercase,
  // as the START of the fence's label (```runner runs as run, ```Read is no verb), and the words after it are read only
  // by move and copy (`replace` anywhere in them). Every other verb takes what it acts on from the block's body, so the
  // card names that and never the words beside the verb. A path-on-the-next-line slip is the server's own whole-word,
  // any-case check (patch, file, continue, image), which only says nothing ran.
  const vm = /^(run|read|outline|view|transcribe|speak|tool|list|move|copy|delete|skill|search|find|meaning|check|sandbox|render)/.exec(s);
  const word = s.split(/\s+/)[0].toLowerCase();
  const head = vm ? vm[1] : /^(patch|file|continue|image)$/.test(word) && s.toLowerCase() === word ? word : "";
  const rest = vm ? s.slice(head.length) : "";
  // ```meaning and ```meaning:<n> (EMB): the question is the body.
  if (head === "meaning") return { verb: "searched by meaning for", target: firstLine(0) };
  const twoPaths = () => {
    const a = firstLine(0), b = firstLine(1);
    return b ? a + " to " + b : a;
  };
  const twoSlip = () => {
    const a = firstLine(0), b = firstLine(1);
    return slip(a, false) || (!!b && slip(b, false));
  };
  switch (head) {
    case "read": {
      // The path may be on the next line, as the protocol writes it (v11.99: the label was empty).
      const p = firstLine(0);
      const r = /^(.*?):(\d+\s*-\s*\d+)$/.exec(p);
      if (slip(r ? r[1] : p, true)) return notRun(p);
      // One path per line (v12.5), as the server reads them: name the first, count the rest.
      // v12.102: a later line that is plainly code (readCodeLine, the server's readLineIsCode) is not read; say so.
      const later = String(body || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(1);
      const code = later.filter(readCodeLine).length, more = later.length - code;
      const target = (r ? r[1] : p) + (more ? " and " + more + " more" : "");
      const lines = r ? "lines " + r[2].replace(/\s+/g, "") : "";
      const notRead = code ? code + " code line" + (code === 1 ? "" : "s") + " not read" : "";
      const meta = [lines, notRead].filter(Boolean).join(", ");
      return meta ? { verb: "read", target, meta } : { verb: "read", target };
    }
    case "outline": return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "outlined", target: firstLine(0) };
    case "view":    return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "viewed", target: firstLine(0) };
    case "transcribe": return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "transcribed", target: firstLine(0) };
    // AUD: the speech is written beside the text as <name>.wav (the server's speechRel).
    case "speak":   return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "spoke", target: firstLine(0) + (/\.(txt|md)$/i.test(firstLine(0)) ? " into " + firstLine(0).replace(/\.(txt|md)$/i, "") + ".wav" : "") };
    case "tool":    return { verb: "ran the tool", target: firstLine(0) };
    case "list":    return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "listed", target: firstLine(0) || "the project" };
    // The media plan's Wave 3 (T3): ```search:<glob> names where; a `regex:` first line is a pattern.
    case "search": {
      const t = firstLine(0), rx = /^regex:\s*(.*)$/i.exec(t), g = /^:\s*(\S.*)$/.exec(rest.trim());
      const meta = [rx ? "a pattern" : "", g ? "in " + g[1].trim() : ""].filter(Boolean).join(", ");
      const target = rx ? rx[1] : t;
      return meta ? { verb: "searched for", target, meta } : { verb: "searched for", target };
    }
    case "find":    return { verb: "found files matching", target: firstLine(0) };
    case "sandbox": {
      const t = firstLine(0);
      const script = scriptOf(t, false);
      if (script) return { verb: "ran", target: script, meta: "in the sandbox" };
      if (codeLine(t)) return { verb: "not run (a line of code, not a file)", target: t };
      return slip(t, false) ? notRun(t) : { verb: "ran", target: t };
    }
    // The media plan's Wave 3 (T5): the lines after the page are steps the page was driven with; counted, as the server reads them.
    case "render": {
      if (slip(firstLine(0), false)) return notRun(firstLine(0));
      const steps = String(body || "").split("\n").map((x) => x.trim()).filter(Boolean).length - 1;
      return steps > 0 ? { verb: "rendered", target: firstLine(0), meta: steps + " step" + (steps === 1 ? "" : "s") } : { verb: "rendered", target: firstLine(0) };
    }
    // v12.5: there is no shell. The server runs ONE script invocation (or a bare script
    // path) in the sandbox and refuses everything else, a multi-line block included.
    case "run": {
      const lines = String(body || "").split("\n").map((x) => x.trim()).filter(Boolean);
      const script = lines.length === 1 ? scriptOf(lines[0], true) : null;
      return script ? { verb: "ran", target: script, meta: "in the sandbox" } : { verb: "not run (there is no shell)", target: lines[0] || "" };
    }
    case "check":   return { verb: "opened", target: firstLine(0) };
    case "skill":   return { verb: "loaded the skill", target: firstLine(0) };
    // `move replace` / `copy replace` (v12.4): the word is the server's overwrite flag,
    // not a path, and both paths are in the body, as parseActions reads them.
    case "move":
    case "copy": {
      if (/\breplace\b/i.test(rest)) {
        const a = firstLine(0), b = firstLine(1);
        const target = b ? a + " over " + b : a;
        return slip(a, false) || (!!b && slip(b, false)) ? notRun(target) : { verb: head === "move" ? "moved over" : "copied over", target };
      }
      return twoSlip() ? notRun(twoPaths()) : { verb: head === "move" ? "moved" : "copied", target: twoPaths() };
    }
    case "delete":  return slip(firstLine(0), false) ? notRun(firstLine(0)) : { verb: "deleted", target: firstLine(0) };
    // A verb that needs its path ON the fence line, written with the path on the
    // next line instead (v12.4): the server runs nothing for it and now says so.
    case "patch":
    case "file":
    case "image":
    case "continue": return rest ? null : { verb: "not run (the path goes on the fence line)", target: firstLine(0) };
    default: return null;
  }
}

/* ------------------------- a tool call still arriving ------------------------- */
/** v12.100: what a native tool call is doing while it streams, in the action group's words: "1 action — writing
 *  index.html · 12.3k characters so far · still arriving…". The verb is PROMPIT's own; the name and the target come from
 *  the model and are only ever set as textContent. */
const LIVE_TOOL_VERBS = {
  write: "writing", write_file: "writing", patch: "patching", patch_lines: "patching", patch_text: "patching", read: "reading", read_file: "reading", outline: "outlining",
  search: "searching for", find_files: "finding files matching", list: "listing", sandbox: "running", skill: "loading the skill", move: "moving", copy: "copying",
  delete: "deleting", view: "attaching", tool: "running the tool", make_image: "making the image", make_video: "making the video", video_info: "inspecting the video", edit_video: "editing the video", audio_info: "inspecting the audio", edit_audio: "editing the audio", make_speech: "making the speech", record_page: "recording", pdf_info: "looking into", pdf_read: "reading", pdf_render: "drawing", html_to_pdf: "printing", edit_pdf: "editing", data_query: "querying", archive_info: "looking inside", doc_read: "reading", image_info: "looking into", edit_image: "editing the image", render_svg: "drawing",
  transcribe: "transcribing", speak: "speaking", meaning: "searching by meaning for", task_complete: "declaring the task complete",
};
function liveToolText(d) {
  const name = String((d && d.name) || "");
  const verb = Object.prototype.hasOwnProperty.call(LIVE_TOOL_VERBS, name) ? LIVE_TOOL_VERBS[name] : (name ? "calling " + name : "calling a tool");
  const target = String((d && d.target) || "");
  const n = Math.max(1, Number(d && d.calls) || 1);
  const chars = Math.max(0, Number(d && d.chars) || 0);
  return n + (n === 1 ? " action — " : " actions — ") + verb + (target ? " " + target : "")
    + " · " + kfmt(chars) + (chars === 1 ? " character" : " characters") + " so far · still arriving…";
}
function buildLiveTool(spec) {
  // The group line's own classes, so it reads as the line it is about to become. No body and no fold: nothing to open.
  const box = document.createElement("div");
  box.className = "actgrp fold livetool";
  const head = document.createElement("div");
  head.className = "actgrphead";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";   // a folded group's mark, as the line it becomes
  const sum = document.createElement("i");
  sum.className = "actgrpsum";
  head.style.cursor = "default";   // nothing to open while it arrives
  head.appendChild(mark); head.appendChild(sum);
  box.appendChild(head);
  box.__sum = sum;
  patchLiveTool(box, spec);
  return box;
}
function patchLiveTool(box, spec) {
  if (box.__sumText !== spec.text) { sepText(box.__sum, liveToolSeps(spec.text)); box.__sumText = spec.text; }
}
/** liveToolText's line as parts for sepText: its LAST two separators are PROMPIT's (before the size, and before "still
 *  arriving…", neither of which can hold a dot); what comes before them holds the model's target, kept whole, so a dot in
 *  a name the model wrote is never coloured. */
function liveToolSeps(text) {
  const b = text.lastIndexOf(" · "), a = b > 0 ? text.lastIndexOf(" · ", b - 1) : -1;
  return a >= 0 ? [text.slice(0, a), text.slice(a + 3, b), text.slice(b + 3)] : [text];
}

/* ----------------------------- action groups ----------------------------- */
/** A loop iteration can run dozens of actions back to back, and each one drew
 *  its own line — the transcript became a wall of commands. Consecutive CLOSED
 *  action blocks now fold into one group card whose header is the tally
 *  ("12 actions — 6 read · 3 searched · 3 wrote"); expanding it reveals the
 *  same cards as before, each still individually expandable against the
 *  group's own accordion (GRP_OPEN). Order is never touched: prose ends a
 *  group, so actions always sit exactly where they happened (§4.3 v10.82). A
 *  block still STREAMING is never swallowed into a folded group — it stays at
 *  top level so the reader can watch it land, and joins on the next repaint. */
/** How a block shown, not run reads on its card (v12.47): the verb says it, the label is its language as before. */
function shownAct(spec) {
  return { verb: "shown, not run", target: String(spec.info || "").trim() || "code", shown: true };
}
function grpSummary(items) {
  const order = [], counts = new Map();
  // v12.47: a block shown, not run (see renderBody) is in the group and is not an action: counted on its own, after them.
  const all = items;
  const shown = all.filter((it) => it.shown).length;
  items = all.filter((it) => !it.shown);
  let n = 0;
  const bump = (v) => { if (!counts.has(v)) { counts.set(v, 0); order.push(v); } counts.set(v, counts.get(v) + 1); n++; };
  for (const it of items) {
    // Short verb labels for the tally; "searched for" would read oddly with a
    // count in front of it, and "loaded the skill" likewise.
    // Tally position reads as "N files <verb>ed", so "wrote" becomes
    // "written"; the child line keeps "wrote <path>", where the model is
    // the subject and the past tense is right.
    const v = it.act.verb === "searched for" ? "searched"
      : it.act.verb === "loaded the skill" ? "loaded skills"
      : it.act.verb === "searched by meaning for" ? "searched by meaning"
      : it.act.verb === "found files matching" ? "found files"
      : it.act.verb === "wrote" ? "written"
      : it.act.verb === "continued" ? "continued"
      : it.act.verb;
    // Next version: a block with outcomes counts its ITEMS, each under its verb when done and under its outcome when not
    // (a three-path read reads "3 read"); a block with none counts once, as before.
    if (Array.isArray(it.outs) && it.outs.length) for (const o of it.outs) bump(o.o === "done" ? v : o.o);
    else bump(v);
  }
  // "Arriving" only while the message streams; an unclosed block in a
  // FINISHED message was cut off, and the tally must not say it is coming
  // (v11.39, seen on test 1.3's transcript).
  const open = all.filter((it) => it.closed === false);
  const live = open.some((it) => it.arriving);
  return (n ? n + (n === 1 ? " action — " : " actions — ") + order.map((v) => counts.get(v) + " " + v).join(" · ") : "")
    + (shown ? (n ? " · " : "") + shown + " shown, not run" : "")
    + (live ? " · one still arriving…" : open.length ? " · one cut off" : "");
}
function buildGrp(spec) {
  const box = document.createElement("div");
  box.className = "actgrp";
  const head = document.createElement("div");
  head.className = "actgrphead";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  const sum = document.createElement("i");
  sum.className = "actgrpsum";
  head.appendChild(mark); head.appendChild(sum);
  const body = document.createElement("div");
  body.className = "actgrpbody";
  box.appendChild(head); box.appendChild(body);
  bindFold(head, box, spec.key);
  // Clicking the open group's background closes it — but never a click that
  // lands on a child card, which has its own fold to run.
  box.onclick = (ev) => {
    if (box.classList.contains("fold")) return;
    if (ev.target.closest(".code, .acts, button, a")) return;
    if (String(getSelection())) return;
    closeOpenFold(box);
    head.title = "Click to expand";
  };
  box.__sum = sum; box.__body = body;
  patchGrp(box, spec);
  return box;
}
function patchGrp(box, spec) {
  applyFoldDefault(box, spec.key, false);
  const label = grpSummary(spec.items);
  if (box.__sumText !== label) { sepText(box.__sum, label); box.__sumText = label; }
  // Next version, LINE COUNTS: the group line's sums, folded and open; made the first time the group has one.
  const total = grpDiffTotal(spec.items);
  const tkey = total ? total.add + "/" + total.del : "";
  if ((total || box.__dn) && box.__dkey !== tkey) {
    if (!box.__dn) {
      box.__dn = document.createElement("span");
      box.__dn.className = "diffn";
      box.__sum.parentNode.insertBefore(box.__dn, box.__sum.nextSibling);
    }
    box.__dn.hidden = !total;
    if (total) fillDiffCounts(box.__dn, total.add, total.del);
  }
  box.__dkey = tkey;
  reconcile(box.__body, spec.items);
}

/** v12.101: whether the chat panel shows a Pump or Prop folder, whose replies are work (renderBody's `work`). */
function workView() {
  const m = $("mode");
  return !!m && (m.value === "loop" || m.value === "butler");
}
/** The message body, in the order the model produced it.
 *
 *  This used to PARTITION every message: `workSpecs` took the thinking and
 *  every action block into one card, `ansSpecs` took all the prose, and they
 *  were drawn one after the other. Position in the reply was discarded at that
 *  line — so a read that happened between two paragraphs appeared above both of
 *  them, stacked with every other action in the turn, and there was no way to
 *  tell what the model did before it said a thing from what it did after.
 *
 *  Now every spec is drawn where it occurs. Thinking is still one card at the
 *  top, because that is where it is pushed and because a message holds all of a
 *  run's reasoning concatenated. Actions collapse to a quiet line of their own
 *  (see actionPhrase and pre.code.act), which is what the work card's summary
 *  used to do for the whole group. */
/** `work` (v12.101): the message is a Pump or Prop run's (workView, or the Prop desk), where every block is either an
 *  action or a block the model only showed. Each code block that is not an action is then drawn as a card in the
 *  group, "shown, not run", never as a raw block: the operator saw whole pages of html laid out in the middle panel
 *  as code, outside the action line (6 November 2026). A Pep answer's code (work false) is drawn as before. */
function renderBody(container, content, streaming, think, parts, liveTool, work, acts) {
  const fk = container.dataset.foldkey || "";
  const specs = [];
  if (think) specs.push({ kind: "think", id: "think", key: fk ? fk + ":think" : "", think, streaming });
  let blockNo = 0, paraNo = 0;
  // Next version: HANDOFF NOTE. A Pump cycle ends with the note HANDOFF_PROMPT asks for (prompit_loop.ts): ## DONE,
  // ## NEXT, ## LEARNED and ## BLOCKED, and nothing else. It streams as an ordinary reply and nothing marks it, so it is
  // known by its shape, the one parseHandoff reads: a reply with no code block whose first line (blank lines and lone
  // think tags aside) is one of those four headings, and, while it streams, only once that line is complete. Null, or
  // the items under each heading as parseHandoff counts them (the first heading of each name up to the next heading,
  // bullets and numbers stripped, blanks dropped, a lone "nothing" under BLOCKED not counted), with no cap. Kept inside
  // renderBody, as WORKING NOTES is, so every copy of renderBody the tests cut from this source still runs whole.
  const handoffNoteOf = (text, segs, live) => {
    if (segs.some((s) => s.type !== "text")) return null;
    const lines = String(text || "").split(/\r?\n/);
    const first = lines.findIndex((l) => l.trim() && !/^\s*<\/?(?:think|thinking|reasoning)>\s*$/i.test(l));
    if (first < 0 || !/^\s{0,3}#{1,6}\s*(?:DONE|NEXT|LEARNED|BLOCKED)\s*$/i.test(lines[first])) return null;
    if (live && first === lines.length - 1) return null;   // its first line is still arriving
    const grab = (name) => {
      const re = new RegExp("^\\s{0,3}#{1,6}\\s*" + name + "\\s*$", "i");
      const start = lines.findIndex((l) => re.test(l));
      const out = [];
      if (start < 0) return out;
      for (let i = start + 1; i < lines.length; i++) {
        if (/^\s{0,3}#{1,6}\s/.test(lines[i])) break;
        const t = lines[i].replace(/^\s*[-*+]\s+/, "").replace(/^\s*\d+[.)]\s+/, "").trim();
        if (t) out.push(t);
      }
      return out;
    };
    return { done: grab("DONE").length, next: grab("NEXT").length, learned: grab("LEARNED").length,
             blocked: grab("BLOCKED").filter((l) => !/^nothing\.?$/i.test(l)).length };
  };
  const addText = (chunk) => {
    const trimmed = chunk.replace(/^\n+|\n+$/g, "");
    if (!trimmed) return;
    // A paragraph that is really the model's NATIVE tool-call syntax
    // (<tool_call>, <function=...>) is not prose and was not executed —
    // PROMPIT only speaks fenced blocks. Rendered as a quiet line saying so
    // rather than raw tag soup; the raw text survives in the tooltip.
    for (const para of trimmed.split(/\n{2,}/)) {
      // A paragraph that is NOTHING but stray think/tool tags is folded the
      // same way (v11.73). Measured on test 1.5: 2,661 </think> and 2,673
      // <tool_call> alone on their lines reached the chat as prose, because
      // splitThinkTags only rescues the FIRST unmatched closer in a reply.
      // DISPLAY ONLY: the text itself is untouched, so the parser, the stored
      // transcript, the foreign-tool nudge and the loop's own cut counter all
      // still see exactly what the model sent.
      const foreign = /^\s*<\/?(?:tool_call|function[=_>]|\|tool[_▁]?call\|)/im.test(para)
        || /^(?:\s*<\/?(?:think|thinking|reasoning|tool_call)>\s*)+$/i.test(para);
      // PROMPIT's OWN control lines, repeated back by the model (v12.4): the
      // budget note and the STATE line are added to what the model is SENT,
      // never to what it writes. Test 1.9.1 (Qwen 3.5 9B) echoed the budget
      // note twice; it read as PROMPIT talking inside the reply.
      // Next version: a Pep turn's kept figures too ("[budget about ...]"), repeated back the same way.
      const echo = !foreign && /^\s*\[(?:BUDGET: about |budget about |STATE after cycle )[\s\S]*\]\s*$/.test(para);
      // A lone think tag on its own line INSIDE a paragraph of prose (v12.4):
      // a reopened thinking block ends in content with its closer, and the
      // tag-only fold above only catches a paragraph that is nothing but tags.
      // Only the tag line is dropped from the display; the text is untouched.
      const shown = foreign || echo ? para
        : para.split("\n").filter((l) => !/^\s*<\/?(?:think|thinking|reasoning)>\s*$/i.test(l))
          .map(stripEndTags)
          .join("\n");
      if (!shown.trim()) continue;
      specs.push({ kind: "para", id: "p" + paraNo++, text: shown, foreign, echo });
    }
  };
  const KNOWN_TOOLS = "write|write_file|patch|patch_lines|patch_text|read|read_file|outline|search|find_files|list|sandbox|skill|move|copy|delete|view|tool|render|make_image|make_video|transcribe|speak|make_speech|record_page|video_info|edit_video|pdf_info|pdf_read|pdf_render|html_to_pdf|edit_pdf|data_query|archive_info|doc_read|image_info|edit_image|render_svg|audio_info|edit_audio|meaning|task_complete";
  const KNOWN_TOOL_RE = new RegExp("^(?:" + KNOWN_TOOLS + ")$", "i");
  const stripEndTags = (l) => {
    let s = l;
    while (s.length) {
      const t = s.trimEnd();
      if (!t.endsWith(">")) break;
      const next = t.replace(/(?:<\/?(?:tool_call|\|tool[_▁]?call\|?)>|<tool[_▁]?call\|>)$/i, "");
      if (next === t) break;
      s = next;
    }
    return s === l ? l : s.trimEnd();
  };
  /** Line-count-preserving pre-cleaner for a finished piece that already holds an appended/executed PROMPIT action fence:
   *  replaces complete known-tool raw <tool_call>/<function=...>/<|tool_call> payloads (even when their arguments hold
   *  blank lines or nested ``` code fences) with the exact same number of newlines before scanFences runs, so seg.at
   *  line indices for ACTION_OUTCOMES stay identical while blank lines and inner code blocks never split into fake
   *  "PROMPIT ignores it" or "shown, not run" cards. Unknown tools and tags inside real fences stay untouched. */
  const blankRecoveredToolCalls = (piece) => {
    if (!/<(?:tool_call|function=|\|tool[_▁]?call)/i.test(piece)) return piece;
    const lines = String(piece).split("\n");
    const lowerLines = lines.map((l) => l.toLowerCase());
    const outsideSpans = [];
    let fenceLen = 0, isFileFence = false, depth = 0, xmlFnEndLine = -1, inXmlParam = false, pos = 0, segStart = -1, lastActPos = -1;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const lineLen = raw.length + (i < lines.length - 1 ? 1 : 0);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      const f = /^[ \t]*(`{3,})([^`\n]*)$/.exec(line);
      if (fenceLen === 0) {
        if (i > xmlFnEndLine) { xmlFnEndLine = -1; inXmlParam = false; }
        if (f && !(xmlFnEndLine >= i && inXmlParam)) {
          if (segStart !== -1) { outsideSpans.push({ start: segStart, end: pos }); segStart = -1; }
          fenceLen = f[1].length;
          const info = f[2].trim();
          isFileFence = /^(?:file|continue):/i.test(info);
          depth = 0;
          if (/^(?:file|patch|continue|image|video|video-info|edit-video|audio-info|edit-audio|record|pdf-info|pdf-read|pdf-render|html-to-pdf|edit-pdf|speech|render-svg|data-query|archive-info|doc-read|image-info|edit-image):/i.test(info)
            || /^(?:run|read|outline|view|transcribe|speak|tool|list|delete|skill|search|find|meaning|check|sandbox|render|move|copy)(?:[:\s]|$)/i.test(info)) lastActPos = pos;
          xmlFnEndLine = -1;
          inXmlParam = false;
        } else {
          if (segStart === -1) segStart = pos;
          const low = lowerLines[i];
          if (xmlFnEndLine < i && low.includes("<function=")) {
            for (let k = i; k < lowerLines.length; k++) {
              if (k > i && lowerLines[k].includes("<function=")) break;
              if (lowerLines[k].includes("</function>")) { xmlFnEndLine = k; break; }
            }
          }
          if (xmlFnEndLine >= i) {
            const lo = low.lastIndexOf("<parameter=");
            const lc = Math.max(low.lastIndexOf("</parameter>"), low.lastIndexOf("</function>"), low.lastIndexOf("</tool_call>"));
            if (lo > lc) inXmlParam = true;
            else if (lc > lo) inXmlParam = false;
          }
        }
      } else if (f) {
        const info = f[2].trim();
        if (isFileFence && fenceLen === 3) {
          if (info && !/\s/.test(info) && !/^(?:file|patch|continue):/i.test(info)) depth++;
          else if (depth > 0) depth--;
          else if (!info) { fenceLen = 0; isFileFence = false; }
        } else if (f[1].length >= fenceLen && info === "") {
          fenceLen = 0;
          isFileFence = false;
        }
      }
      pos += lineLen;
    }
    if (segStart !== -1) outsideSpans.push({ start: segStart, end: pos });
    if (lastActPos < 0 || !outsideSpans.length) return piece;
    const keepNewlines = (m) => m.replace(/[^\n]/g, "");
    let out = "", cur = 0;
    for (const sp of outsideSpans) {
      if (sp.start >= lastActPos) break;
      const end = Math.min(sp.end, lastActPos);
      out += piece.slice(cur, sp.start);
      let seg = piece.slice(sp.start, end);
      const segLow = seg.toLowerCase();
      if (segLow.includes("</function>")) {
        seg = seg.replace(/(?:<tool_call>\s*)?<function=["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/gi,
          (m, name, inner) => {
            if (!KNOWN_TOOL_RE.test(name)) return m;
            if (/^[ \t]*`{3,}/m.test(inner) && !/<parameter=/i.test(inner)) return m;
            return keepNewlines(m);
          });
      }
      if (segLow.includes("</tool_call>")) {
        seg = seg.replace(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/gi, (m, body) => {
          const nm = /"name"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(body);
          return nm && KNOWN_TOOL_RE.test(nm[1]) ? keepNewlines(m) : m;
        });
      }
      if (/<tool[_▁]?call\|>/i.test(seg)) {
        seg = seg.replace(/<\|tool[_▁]?call\|?>\s*call:([A-Za-z_][A-Za-z0-9_]*)[\s\S]*?<tool[_▁]?call\|>/gi,
          (m, name) => KNOWN_TOOL_RE.test(name) ? keepNewlines(m) : m);
      }
      out += seg;
      cur = end;
    }
    return out + piece.slice(cur);
  };
  // Each reply is read on its own, as the server read it (v11.99). Every reply
  // but the last is finished, so its strays are dropped and an unclosed block
  // in it was cut off; only the reply still streaming can be arriving.
  const rawPieces = replyPieces(content, parts);
  const pieces = rawPieces.map(blankRecoveredToolCalls);
  for (let pi = 0; pi < pieces.length; pi++) {
    const live = streaming && pi === pieces.length - 1;
    const segs = scanFences(pieces[pi], !live);
    // Next version: a handoff note is ONE folded card in place of its paragraphs (handoffNoteOf). Every line of the
    // reply is inside it; a reply in any other shape is drawn as before.
    const note = handoffNoteOf(rawPieces[pi], segs, live);
    if (note) {
      // Pump: Handoff note drawn like the Compacted card: one title, "Handoff note: " and the counts that are not zero, in
      // the note's order ("Handoff note: 4 done, 5 next, 1 learned"); while it arrives, and with no counts, "Handoff note".
      const counts = ["done", "next", "learned", "blocked"].filter((k) => note[k] > 0).map((k) => note[k] + " " + k).join(", ");
      specs.push({ kind: "handoff", id: "h" + pi, key: fk ? fk + ":h" + pi : "", label: "Handoff note" + (!live && counts ? ": " + counts : ""),
                   text: rawPieces[pi].replace(/^\n+|\n+$/g, ""), sum: "", streaming: live });
      continue;
    }
    const pa = acts ? actsForPiece(acts, pi, pieces.length) : [];
    for (let si = 0; si < segs.length; si++) {
      const seg = segs[si];
      if (seg.type === "text") { addText(seg.text); continue; }
      // An unclosed fence is either still arriving or was truncated. Either
      // way its content is a PREFIX of the real file, so it must not be
      // written — PROMPIT writes only closed blocks, so a truncated file never
      // a good one. patchCode reads `closed` for exactly that. Only the LAST
      // block of the reply still streaming can still be arriving; any other
      // unclosed block was cut off.
      const n = blockNo++;
      const outs = pa.length ? outsFor(pa, seg) : [];
      specs.push({ kind: "code", id: "c" + n, key: fk ? fk + ":code" + n : "",
                   info: seg.info, body: seg.body, closed: seg.closed, piece: pi,
                   arriving: live && si === segs.length - 1 && seg.closed === false,
                   ...(outs.length ? { outs, outsKey: JSON.stringify(outs) } : {}) });
    }
  }

  // Fold EVERY run of consecutive action blocks — a single one included — into
  // one group spec, so the transcript reads as prose with one tally line per
  // work stretch (operator's rule, v11.5: "all non-prose output summarized in
  // one line"). Prose or an ordinary fence ends the run, so source order is
  // preserved exactly. A block still STREAMING joins its group too; the tally
  // says one is still arriving rather than the card popping out of the fold.
  const shaped = [];
  let run = [];
  const flushRun = () => {
    if (run.length) {
      const gid = "g" + run[0].id;
      const gkey = fk ? fk + ":" + gid : "";
      for (const c of run) c.grpKey = gkey || gid;
      shaped.push({ kind: "agrp", id: gid, key: gkey, items: run });
    }
    run = [];
  };
  // v12.47: an ordinary block AFTER a read, a list, an outline or a search in the SAME reply was written before PROMPIT
  // returned anything (the server cuts the step there now, prompit_loop.ts inventedAfterReadAt). It looked like an action
  // card and was missing from the tally, so it is drawn as one that says what it is, "shown, not run", and the tally
  // counts it apart from the actions. Only after a read, so a Pep answer's code, which follows none, is drawn as before.
  // v12.101: and every such block of a Pump or Prop reply (`work`), wherever it stands, so a whole page the model only
  // showed sits in the action line as one card and is not laid out as code between them.
  let readPiece = -1;
  for (const sp of specs) {
    if (sp.kind === "code") {
      const act = actionPhrase(sp.info, sp.body);
      if (act) {
        if (/^(read|listed|outlined|searched for|found files matching)$/.test(act.verb)) readPiece = sp.piece;
        // Next version: a verb the parse already gives (`parsed`, a patch with neither a range nor a hunk) reads as it did,
        // on its card and in the tally; the server's outcome for it is not drawn.
        if (act.parsed) { delete sp.outs; delete sp.outsKey; }
        sp.act = act; run.push(sp); continue;
      }
      if (readPiece === sp.piece || work) { sp.shown = true; sp.act = shownAct(sp); run.push(sp); continue; }
    }
    flushRun();
    shaped.push(sp);
  }
  flushRun();
  // Collapse wrapper-only foreign tool tags (<tool_call>, <function=...>, </parameter>, </tool_call>) around executed
  // action groups, AND collapse cleanly-closed recovered PROMPIT tool-call payloads followed by an executed action
  // group, while keeping any genuinely ignored/unmapped tool-call payload visible.
  {
    const openOnly = /^(?:\s*<(?:tool_call|function(?:[=_>\s][^>\n]*)?|parameter(?:[=_>\s][^>\n]*)?|invoke(?:[=_>\s][^>\n]*)?|\|tool[_▁]?call\|?)>\s*)+$/i;
    const closeOnly = /^(?:\s*<\/(?:tool_call|function|parameter|invoke|\|tool[_▁]?call\|?|tool[_▁]?call\|)>\s*)+$/i;
    const stripRecoveredCalls = (txt) => {
      const s = String(txt || "").trim();
      if (!s) return null;
      let count = 0, ok = true, rest = s;
      const sLow = s.toLowerCase();
      if (sLow.includes("</function>")) {
        rest = rest.replace(/(?:<tool_call>\s*)?<function=["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*>[\s\S]*?<\/function>(?:\s*<\/tool_call>)?/gi,
          (_, name) => { count++; if (!KNOWN_TOOL_RE.test(name)) ok = false; return ""; });
      }
      if (sLow.includes("</tool_call>")) {
        rest = rest.replace(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/gi, (_, body) => {
          count++;
          const m = /"name"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(body);
          if (!m || !KNOWN_TOOL_RE.test(m[1])) ok = false;
          return "";
        });
      }
      if (/<tool[_▁]?call\|>/i.test(rest)) {
        rest = rest.replace(/<\|tool[_▁]?call\|?>\s*call:([A-Za-z_][A-Za-z0-9_]*)[\s\S]*?<tool[_▁]?call\|>/gi,
          (_, name) => { count++; if (!KNOWN_TOOL_RE.test(name)) ok = false; return ""; });
      }
      if (!count || !ok) return null;
      rest = rest.split("\n").map(stripEndTags).join("\n").trim();
      if (/^\s*<\/?(?:tool_call|function[=_>]|\|tool[_▁]?call\|)/im.test(rest)) return null;
      return rest;
    };
    const realAct = (s) => !!(s && s.kind === "agrp" && s.items.some((c) => !c.shown));
    const kept = /** @type {any[]} */ ([]);
    for (let i = 0; i < shaped.length; i++) {
      const sp = shaped[i];
      if (sp.kind === "para" && sp.foreign) {
        const prev = kept[kept.length - 1];
        const prev2 = kept[kept.length - 2];
        const next = shaped[i + 1];
        if (openOnly.test(sp.text) && realAct(next)) continue;
        if (closeOnly.test(sp.text) && (realAct(prev) || (prev && prev.kind === "para" && prev.foreign)
            || (prev && prev.kind === "agrp" && prev2 && prev2.kind === "para" && prev2.foreign))) continue;
        if (shaped.slice(i + 1).some(realAct)) {
          const rest = stripRecoveredCalls(sp.text);
          if (rest === "") continue;
          if (rest !== null) { kept.push({ ...sp, text: rest, foreign: false }); continue; }
        }
      }
      kept.push(sp);
    }
    shaped.splice(0, shaped.length, ...kept);
  }
  // Next version: WORKING NOTES. In a Pump or Prop reply (`work`) a run of paragraphs followed by anything else is the
  // model working things out on the way to an action, and drawn in full it buried the action lines. Such a stretch folds
  // into one card, THINKING's look and its fold, all but its last paragraph, which stays readable beneath it. Only when
  // the paragraphs it would fold hold more than 4 non-blank lines or more than 400 characters, never the turn's last
  // stretch (nothing follows it), and never in a Pep answer. DRAWING ONLY: the reply, what is stored, sent, parsed and
  // copied are untouched, and the paragraphs inside are drawn by the paragraph builder as before.
  if (work) {
    const folded = /** @type {any[]} */ ([]);
    for (let i = 0; i < shaped.length;) {
      if (shaped[i].kind !== "para") { folded.push(shaped[i++]); continue; }
      let j = i;
      while (j < shaped.length && shaped[j].kind === "para") j++;
      const items = shaped.slice(i, j - 1);
      let lines = 0, chars = 0;
      for (const it of items) {
        chars += it.text.length;
        for (const l of it.text.split("\n")) if (l.trim()) lines++;
      }
      if (j < shaped.length && j - i >= 2 && (lines > 4 || chars > 400)) {
        const nid = "n" + items[0].id;
        folded.push({ kind: "notes", id: nid, key: fk ? fk + ":" + nid : "", items, lines });
        folded.push(shaped[j - 1]);
      } else for (let k = i; k < j; k++) folded.push(shaped[k]);
      i = j;
    }
    shaped.splice(0, shaped.length, ...folded);
  }
  // v12.100: a native tool call still arriving, as ONE action line at the live end, in the group line's own words and
  // look (liveToolText). Never a code block and never its arguments: the call is run whole when the reply ends, and
  // its action line then arrives as text, in its group, as any other action. Only while the message streams.
  if (streaming && liveTool) shaped.push({ kind: "livetool", id: "livetool", text: liveToolText(liveTool) });

  // Built once and then reused: rebuilding this every frame is exactly the
  // churn the reconciler exists to avoid.
  if (!container.__ans) {
    const ans = document.createElement("div");
    ans.className = "ans";
    container.appendChild(ans);
    container.__ans = ans;
  }
  // One container, one pass, source order. No partition, no work card.
  reconcile(container.__ans, shaped);
  // The face lives at the live end of the message. It used to sit on the work
  // line while there was one, so the answer got a plain bar instead; with no
  // work line there is only ever one place for it, and no way to draw two.
  ensureCaret(container.__ans, streaming, true);
  // Pump: Handoff note drawn like the Compacted card: what was drawn, so turnEl can tell a reply that is a handoff note and
  // nothing else.
  return shaped;
}

/* A loop run streams every step into ONE message, so by the fourth step
   that message can hold several complete files. Re-highlighting all of
   them on every animation frame saturated the main thread and made the whole
   app feel hung — which reads as "the run is stuck". A finished block never
   changes, so its highlighted HTML is memoised; only the block still being
   written is recomputed. */
const hlCache = new Map();
const HL_CACHE_MAX = 120;
function highlightCached(body, hint) {
  // NUL separator, written as an escape: with a plain space, a hint that
  // contains a space could collide with a different block and render it in
  // the wrong language.
  const key = hint + "\u0000" + body;
  const hit = hlCache.get(key);
  if (hit !== undefined) return hit;
  const html = highlightCode(body, hint);
  // Bounded, FIFO. The streaming block churns one entry per frame, so without
  // a cap this would grow without limit during a long reply.
  if (hlCache.size >= HL_CACHE_MAX) hlCache.delete(hlCache.keys().next().value);
  hlCache.set(key, html);
  return html;
}

/** Build a code block ONCE. Everything that changes as it streams is applied by
 *  patchCode against the same nodes, so the header — and the click handler on
 *  it — is never detached while the reader is pressing on it. */
function buildCode(spec) {
  const pre = document.createElement("pre");
  pre.className = "code";
  const head = document.createElement("div");
  head.className = "codehead";
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  // The verb, for an action. Its own element rather than part of the label, so
  // the path beside it stays UPRIGHT and monospaced inside the italic sentence:
  // italic monospace is markedly harder to read, and a path is a string you may
  // have to match character for character (§4.2p, and the same rule .turn.sys
  // already follows).
  const verb = document.createElement("i");
  verb.className = "actverb";
  const label = document.createElement("b");
  const sum = document.createElement("span");
  sum.className = "blocksum";   // see buildThink: .foldsum belongs to the mission card
  const acts = document.createElement("div");
  acts.className = "acts";
  // Read through the live spec, not a captured `body`: the closure outlives
  // every patch, so capturing the first chunk would copy a truncated file.
  acts.appendChild(makeCopyButton("iconact", "Copy this code", () => pre.__spec.body));
  const rev = document.createElement("button");
  acts.appendChild(rev);
  head.appendChild(mark); head.appendChild(verb); head.appendChild(label);
  head.appendChild(sum); head.appendChild(acts);
  pre.__grpKey = spec.grpKey || "";   // read by bindFold/applyFoldDefault at use
  bindFold(head, pre, spec.key);
  const code = document.createElement("code");
  pre.appendChild(head); pre.appendChild(code);
  pre.__label = label; pre.__sum = sum; pre.__rev = rev; pre.__code = code; pre.__acts = acts;
  pre.__verb = verb;
  patchCode(pre, spec);
  return pre;
}
function patchCode(pre, spec) {
  const prev = pre.__spec;
  pre.__spec = spec;
  // A label after a space (scanFences) is no file to the server, so none here either.
  const lab = /^\s/.test(spec.info) ? null : labelledFileInfo(spec.info);
  const isFile = /^file:/i.test(spec.info) || lab !== null;
  const rel = lab ? lab.rel : isFile ? spec.info.slice(5).trim() : "";
  // Collapsed once the block is CLOSED. A written file is read once in the
  // review pane, not scrolled past forever in the transcript; a block still
  // arriving stays open so you can watch it land.
  const streaming = spec.closed === false;
  applyFoldDefault(pre, spec.key, streaming);
  // An ACTION reads as a sentence; an ordinary fence is left exactly as it was, unless it was shown after a read (v12.47).
  let act = actionPhrase(spec.info, spec.body) || (spec.shown ? shownAct(spec) : null);
  // Next version: what became of its items, once known (outcomeAct). A card with none reads as before.
  if (act && !act.shown && Array.isArray(spec.outs) && spec.outs.length) act = outcomeAct(act, spec.outs);
  const outsMoved = !prev || (prev.outsKey || "") !== (spec.outsKey || "");
  if (!prev || prev.info !== spec.info || prev.body !== spec.body || !!prev.shown !== !!spec.shown || outsMoved) {
    // Next version: no "quiet" class. Copy waits for hover or focus on every folded action line, by prompit.css alone,
    // and `open →` never does; keyed on act.file, a patch line kept its lone Copy lit.
    pre.classList.toggle("act", !!act);
    pre.__verb.textContent = act ? act.verb : "";
    pre.__label.textContent = act ? act.target : (String(spec.info || "").trim() || "code");
    const title = act && act.title ? act.title : "";
    pre.__verb.title = title; pre.__label.title = title; pre.__sum.title = title;
  }
  if (!prev || prev.body !== spec.body || prev.info !== spec.info || !!prev.shown !== !!spec.shown || outsMoved) {
    // For a write the figure is the size of what was written. For a read or a
    // patch it is the range asked for; counting the lines of a `read` block's
    // body would report the size of the REQUEST, which is meaningless. A block
    // shown, not run is sized like an ordinary one.
    // act.meta as parts: outcomeAct's ["2 of 3", its reason] gets one green dot between them, and nothing inside a part is
    // read for dots (a reason can quote a path). A label read from the block stays plain text.
    if (act && !act.shown && act.meta && act.meta.length) sepText(pre.__sum, Array.isArray(act.meta) ? act.meta : [act.meta]);
    else pre.__sum.textContent = act && !act.shown ? (act.file ? lineLabel(spec.body) : "") : lineLabel(spec.body);
  }
  // Next version, LINE COUNTS: what its write changed, once PROMPIT has done it (patchDiff).
  if (!prev || outsMoved || !!prev.shown !== !!spec.shown || prev.info !== spec.info) patchDiff(pre, act && !act.shown ? actDiffOf(spec.outs) : null);
  // Next version: an image or a video to make (act.media) shows its prompt as wrapped plain text, set as text, never
  // coloured as code. Its fence line can still be arriving while the body is empty, so a change of kind redraws it too.
  const media = !!(act && act.media);
  if (!prev || prev.body !== spec.body || pre.__media !== media) {
    pre.__media = media;
    pre.classList.toggle("mediaprompt", media);
    // highlightCode escapes everything itself; this is the only innerHTML that
    // touches model output, and it is why the highlighter's escaping is tested.
    if (media) pre.__code.textContent = spec.body.replace(/\n$/, "");
    else pre.__code.innerHTML = highlightCached(spec.body, isFile ? rel : spec.info);
  }
  // A fence with no closing ``` is either still arriving or was TRUNCATED
  // (the reply hit its token limit mid-file). Either way the file was never
  // written — PROMPIT writes only closed blocks — so the button says which
  // rather than offering to open something that is not there.
  const openRel = isFile ? rel : (media && act && act.target ? act.target : "");
  if (!prev || prev.closed !== spec.closed || prev.info !== spec.info || prev.arriving !== spec.arriving) {
    pre.__rev.hidden = !openRel;
    const cut = streaming && !spec.arriving;
    pre.__rev.textContent = cut ? "✂ cut off" : (streaming ? "…writing" : "open →");
    pre.__rev.disabled = streaming;
    pre.__rev.title = cut
      ? "the reply was cut off mid-file, so this was NOT written — it is only a prefix. Ask again, or raise MAX REPLY"
      : (streaming ? "still streaming, wait for the block to finish" : "open this file as it now is on disk");
  }
  // Always through the live spec, for the same reason as Copy above. It opens
  // the file from DISK, not this block's text: the two agree, and only the
  // disk copy is the thing that can be run.
  pre.__rev.onclick = openRel && !streaming ? () => openWrittenFile(openRel) : null;
  pre.firstElementChild.title = "Click to " + (pre.classList.contains("fold") ? "expand" : "collapse");
}

/* Which tab and how many messages the #stream DOM currently reflects, so a
   token can update one node instead of rebuilding the whole transcript.
   Next version: and from which message (renderedBase, a sequence number, msgSeq), and whether older messages have left
   the top since it was drawn (renderedCut: the turns added in that same draw get no entrance animation, as before). */
let renderedTab = null, renderedCount = -1, renderedBase = 0, renderedCut = false;

/* KEYS THAT DO NOT MOVE (next version). A message's key on this page is its SEQUENCE NUMBER: how many messages left the
   top of this folder's chat in this page load (t.seqBase, a page-only field of the folder, never on a message) plus its
   index. It never changes while the message is on the page, so when older turns leave the top the kept turns' fold,
   card and read-aloud keys stay right and nothing on screen is drawn again. One helper each way. */
function msgSeq(t, i) { return (t.seqBase || 0) + i; }
function msgIdx(t, seq) { return seq - (t.seqBase || 0); }
/** The sequence number a key of folder `t` names ("<id>#<seq>…"), or -1 when it is not a key of one of its messages. */
function keySeq(t, key) {
  const p = t.id + "#";
  if (typeof key !== "string" || !key.startsWith(p)) return -1;
  const m = /^(\d+)/.exec(key.slice(p.length));
  return m ? Number(m[1]) : -1;
}
/** Every remembered key of folder `t` moved to `to(seq)`, or forgotten when that answers -1: the one open card, each
 *  group's open card, and the reply being read aloud (its button unlit; the reading itself goes on). */
function moveKeys(t, to) {
  const move = (key) => {
    const s = keySeq(t, key);
    if (s < 0) return key;
    const n = to(s);
    return n < 0 ? null : t.id + "#" + n + key.slice((t.id + "#" + s).length);
  };
  const open = move(OPEN_FOLD);
  if (open === null && OPEN_FOLD !== null) OPEN_NODE = null;
  OPEN_FOLD = open;
  // All read first, then written back: a key moved down must not land on one still to be read.
  const groups = [...GRP_OPEN];
  GRP_OPEN.clear();
  for (const [g, v] of groups) {
    const g2 = move(g);
    if (g2 !== null) GRP_OPEN.set(g2, v && typeof v === "object" ? { ...v, key: move(v.key) } : v);
  }
  if (typeof say !== "undefined" && say && typeof say.key === "string") { const k = move(say.key); say.key = k === null ? t.id + "#-" : k; }
  // PROMPIT's open cards (pgSync): a card whose first message left keeps its state on the first of its messages that stayed.
  const cards = [...PG_OPEN];
  for (const [k] of cards) if (keySeq(t, k) >= 0) PG_OPEN.delete(k);
  for (const [k, last] of cards) {
    const s = keySeq(t, k);
    if (s < 0) continue;
    let first = -1, end = -1;
    for (let x = s; x <= last; x++) { const n = to(x); if (n < 0) continue; if (first < 0) first = n; end = n; }
    if (first >= 0) PG_OPEN.set(t.id + "#" + first, end);
  }
}
/** A chat loaded afresh into folder `t` (New chat, a chat opened from HISTORY, the chat read on opening the folder): its
 *  keys start again from 0, and the old chat's are forgotten, so an open card of the old chat never opens a message of
 *  the new one. */
function chatFresh(t) {
  moveKeys(t, () => -1);
  t.seqBase = 0;
}

/* THE PAGE KEEPS WHAT THE SERVER KEEPS (next version). A chat is saved as its last CHAT_MAX_MESSAGES turns within
   CHAT_MAX_CHARS characters (normalizeTranscript), but the page used to keep every message of the session and draw them
   all again on every reply: ~290 ms a redraw at 850 messages, measured. The two numbers come from /api/config
   (chat_keep), never typed here; null until then, and nothing is trimmed. */
let chatKeep = null;
/** Drop the oldest messages of `t` past what the server keeps, by its rule, so the saved messages on the page are the ones
 *  a reload shows: adjacent user messages are one turn, and so are adjacent replies with notes between them; a note is
 *  one. PROMPIT's own lines are never saved and not counted: each goes once it sits before the oldest kept saved message,
 *  and in a folder with no saved message at all only as many of the newest are kept as saved messages would be.
 *  A turn is never split, a reply is never the first turn kept (the server drops it), and the last prompt with everything
 *  after it is never cut. Answers how many were dropped. */
function trimChat(t) {
  if (!t || !chatKeep) return 0;
  const ms = t.messages, maxN = chatKeep.messages, maxC = chatKeep.chars;
  const turnish = (r) => r === "user" || r === "assistant";
  let units = 0, chars = 0, from = ms.length, role = "", over = false, saved = false;
  for (let i = ms.length - 1; i >= 0; i--) {
    const r = ms[i].role;
    if (r === "system") continue;   // PROMPIT's own line: not saved, not counted
    saved = true;
    if (!turnish(r) || r !== role) units++;
    if (turnish(r)) role = r;
    chars += String(ms[i].content || "").length;
    if (units > maxN || (chars > maxC && units > 2)) { over = true; break; }   // the server keeps two turns whatever their size
    from = i;
  }
  if (!saved) {
    // No saved message at all, only PROMPIT's lines: the newest are kept, as many as saved messages would be.
    if (ms.length <= maxN) return 0;
    from = ms.length - maxN;
  } else {
    if (!over) return 0;
    // Never inside a turn that began before the cut, and never on a reply: what is left starts at a user turn.
    const before = (k) => { for (let j = k - 1; j >= 0; j--) if (turnish(ms[j].role)) return ms[j].role; return ""; };
    for (;;) {
      let k = from;
      while (k < ms.length && !turnish(ms[k].role)) k++;
      if (k >= ms.length) break;
      if (ms[k].role === before(from) || ms[k].role === "assistant") { from = k + 1; continue; }
      break;
    }
    // A PROMPIT line before the oldest kept saved message goes with what it followed.
    while (from < ms.length && ms[from].role === "system") from++;
    // The last prompt and everything after it always stay: a run in progress, or one long run's own lines, is never cut.
    // With no prompt at all, a reply still being written stays.
    let lastUser = -1;
    for (let i = ms.length - 1; i >= 0; i--) if (ms[i].role === "user") { lastUser = i; break; }
    from = Math.min(from, lastUser >= 0 ? lastUser : t.streamIdx >= 0 ? t.streamIdx : ms.length);
    if (from <= 0) return 0;
    t.chatTrimmed = true;   // saved messages left: the line at the top says so
  }
  ms.splice(0, from);
  if (t.streamIdx >= 0) t.streamIdx = Math.max(-1, t.streamIdx - from);
  // Next version: every kept message keeps its key (msgSeq), so nothing is moved: only the keys of the ones that left
  // are forgotten. The screen takes their turns off the top on its next draw (drawChat) and draws nothing else again.
  t.seqBase = (t.seqBase || 0) + from;
  moveKeys(t, (s) => s < t.seqBase ? -1 : s);
  if (renderedTab === t.id) renderedCut = true;
  return from;
}
/** Whether older messages may have left the chat on screen: trimmed here, or read back already holding as many turns as
 *  are kept (chatFull, set as it is read), since the page cannot tell whether more were there. */
function chatAtLimit(t) {
  return !!(t && chatKeep && t.chatTrimmed);
}
/** Whether a chat read back holds as many turns as the server keeps, counted as trimChat counts them. */
function chatFull(t) {
  if (!t || !chatKeep) return false;
  let units = 0, role = "";
  for (const m of t.messages) {
    if (m.role === "system") continue;
    if (m.role !== "user" && m.role !== "assistant") { units++; continue; }
    if (m.role !== role) units++;
    role = m.role;
  }
  return units >= chatKeep.messages;
}
/** Next version: the server's numbers from /api/config (init). A chat read back before they came was not marked (chatFull
 *  answers false without them), so each open one is marked now, and the chat on screen is drawn again if its mark changed.
 *  Absent or not numbers: nothing changes; nothing is trimmed and no line is drawn. */
function keepChatAs(k) {
  if (!(k && Number.isInteger(k.messages) && k.messages > 0 && Number.isInteger(k.chars) && k.chars > 0)) return;
  chatKeep = { messages: k.messages, chars: k.chars };
  for (const t of tabs.values()) {
    if (!t.messages.length || t.chatTrimmed) continue;
    t.chatTrimmed = chatFull(t);
    if (t.chatTrimmed && t === AT()) renderChat();
  }
}
/* v12.101: whether that DOM drew the replies as work (workView), so a mode switch that keeps the folder on screen
   draws them again (onMode). */
let renderedWork = false;

function atBottom(host, tol = 48) { return host.scrollHeight - host.scrollTop - host.clientHeight < tol; }

/** Whether the transcript is following new output. Per tab, because two
 *  projects are two conversations and a reader parked in one has not asked
 *  anything of the other. */
function following(t) { return !t || t.followTail !== false; }

/** Next version: where PROMPIT put the stream is kept (read back, as the browser clamps it), so a scroll event for that
 *  very position is known not to be the reader's (onStreamScroll). */
function scrollToBottom(host) { host.scrollTop = host.scrollHeight; host.__putAt = host.scrollTop; }

/**
 * followTail is simply "is the reader at the bottom", re-read on every scroll
 * with a TIGHT tolerance. 48px was what let a small scroll-up still count as
 * being at the bottom, so the next streamed frame hauled them back.
 *
 * OUR writes are not counted. A first version counted them and skipped that
 * many events, and it swallowed the reader's own scroll whenever a
 * programmatic write produced no event (the position had not changed) and left
 * the count high. Next version: the position PROMPIT last put the stream at is
 * compared instead (scrollToBottom keeps it), because the geometry alone is not
 * the reader's: a layout change above the stream moves the bottom away while
 * the stream sits exactly where it was put.
 */
function onStreamScroll() {
  const t = AT(), host = $("stream");
  // Next version (the demo videos' "stops following after a handoff"): the page's own layout can move the bottom away
  // with nobody scrolling. At a handoff the Pump card above the stream grows (its phase, LAST HANDOFF), the stream gets
  // shorter, and the scroll event PROMPIT's last scrollToBottom queued was handled one frame later, read "not at the
  // bottom" and stopped following. Leaving the bottom counts only when the stream is not where PROMPIT put it; being at
  // the bottom always counts.
  if (t) {
    if (atBottom(host, 8)) t.followTail = true;
    else if (host.scrollTop !== host.__putAt) t.followTail = false;
  }
  updateJump();
}

/* ------------------------ jump to top / bottom ------------------------ */
/* A loop can run for hours and the transcript gets long. These are the way
   back to the latest message after scrolling up to re-read something. */
function jumpChat(dir) {
  const host = $("stream");
  const t = AT();
  if (t) t.followTail = dir > 0;
  // Instant, not smooth. A transcript from a long loop is tens of thousands of
  // pixels; animating that is a wait to sit through rather than a shortcut, and
  // it leaves the buttons showing the wrong state until it finishes.
  host.scrollTop = dir < 0 ? 0 : host.scrollHeight;
  updateJump();
}

/** Show the buttons only when there is somewhere to go, and dim the one that
 *  would do nothing. A control that is always visible and often useless is
 *  just clutter over the text. */
/** Shared by the chat and the shell: one implementation, two scrollers. The
 *  shell log from a long build is every bit as long as the transcript, and it
 *  had no way back to the bottom once you scrolled up. */
function updateJumpFor(hostId, boxId) {
  const host = $(hostId), box = $(boxId);
  if (!host || !box) return;
  const scrollable = host.scrollHeight - host.clientHeight > 120;
  box.classList.toggle("hidden", !scrollable);
  if (!scrollable) return;
  $(boxId + "-up").disabled = host.scrollTop <= 4;
  $(boxId + "-down").disabled = atBottom(host);
}
function updateJump() { updateJumpFor("stream", "jump"); }
function updateShellJump() { updateJumpFor("shell", "shell-jump"); }
/** The desk's own pair (v11.39). Shown in TRANSCRIPTS only: the other views
 *  are short, and a control that is always visible and often useless is
 *  clutter. */
function updatePropJump() {
  const box = $("btl-jump");
  if (!box) return;
  if (propViewNow !== "chat" || $("mode").value !== "butler") { box.classList.add("hidden"); return; }
  updateJumpFor("btl-views", "btl-jump");
}
function jumpProp(dir) {
  const host = $("btl-views");
  if (!host) return;
  host.scrollTop = dir < 0 ? 0 : host.scrollHeight;
  updatePropJump();
}
function jumpShell(dir) {
  const host = $("shell");
  if (!host) return;
  // Instant, for the same reason as the chat: a build log is tens of thousands
  // of pixels and animating it is a wait, not a shortcut.
  host.scrollTop = dir < 0 ? 0 : host.scrollHeight;
  updateShellJump();
}

/* Two overlapping rounded rectangles — the standard copy glyph. Inline SVG so
   there is no icon font and no network fetch; built with createElementNS, so
   nothing here ever goes near innerHTML. */
function copyIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const back = document.createElementNS(NS, "rect");
  back.setAttribute("x", "5.5"); back.setAttribute("y", "5.5");
  back.setAttribute("width", "8"); back.setAttribute("height", "9"); back.setAttribute("rx", "1.5");
  const front = document.createElementNS(NS, "path");
  front.setAttribute("d", "M10.5 3.5v-1a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1");
  svg.appendChild(back); svg.appendChild(front);
  return svg;
}

/** A tick, shown briefly in place of the icon once something is copied. */
function tickIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2"); svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round"); svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", "M3 8.5l3.5 3.5L13 5");
  svg.appendChild(p);
  return svg;
}

/** Wire any button to copy `getText()`, swapping the icon for a tick. */
function makeCopyButton(cls, title, getText, onFallback) {
  const b = document.createElement("button");
  b.className = cls;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.appendChild(copyIcon());
  b.onclick = () => {
    const text = getText();
    const done = () => {
      b.replaceChildren(tickIcon());
      b.classList.add("copied");
      setTimeout(() => { b.replaceChildren(copyIcon()); b.classList.remove("copied"); }, 1200);
    };
    const write = navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error("no clipboard"));
    write.then(done).catch(() => {
      b.title = "Clipboard blocked, press Ctrl+C";
      if (onFallback) onFallback();
      setTimeout(() => { b.title = title; }, 2500);
    });
  };
  return b;
}

/** Select an element's text, so a blocked clipboard still leaves the operator
 *  able to press Ctrl+C themselves rather than losing the message. */
function selectText(el) {
  try {
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } catch (e) { /* selection unavailable */ }
}

/** The page of a mode with no folder on screen (v12.37). Said in the mode's own words and, when the folder the operator
 *  came from can be used here, with the button that brings it across. Built from text nodes: a folder's name is the
 *  filesystem's, never markup (§3). */
function renderModeEmpty(host) {
  const m = $("mode").value;
  const name = MODE_NAME[m] || m;
  host.textContent = "";
  const wrap = document.createElement("div");
  wrap.className = "empty";
  const say = document.createElement("p");
  sepText(say, m === "oneshot"
    ? "No project open. Pick one from RECENT in the projects panel, or open a folder. In Pep mode you can also just type: the chat goes to the PROMPIT Chats folder in your Documents, and keeps its files in a folder of its own there."
    : "Nothing is open in " + name + ". Pick a folder from RECENT · " + name.toUpperCase() + " in the projects panel, or open one above.");
  wrap.appendChild(say);
  if (modeOffer && modeOffer.name && byName(modeOffer.name)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn sm mo-use";
    b.textContent = "Use " + modeOffer.name + " in " + name;
    b.title = modeOffer.name + " is open in another mode. Listing it here brings it across; it stays open there too.";
    b.onclick = () => { useHere().catch(oops); };
    wrap.appendChild(b);
  }
  host.appendChild(wrap);
}

/** The page of a chat with no messages yet. v12.85 (UI review #2): with nothing to run text with (`kind`, chatEmptyKind:
 *  "none" chosen, or llama-server "not-found"), it says so in the app's empty-state line, with two small buttons, as
 *  "Use … in …" is offered above: Open ENGINE (the engine settings, on TXT) and Engine paths (where llama-server and the
 *  models are). Built from text nodes. */
function renderChatEmpty(host, kind) {
  const wrap = document.createElement("div");
  wrap.className = "empty";
  if (!kind) {
    wrap.textContent = "No messages yet. Describe what you want built.";
    host.appendChild(wrap);
    return;
  }
  const say = document.createElement("p");
  say.textContent = kind === "strata"
    ? "No engine yet: " + String((llama.strata && llama.strata.problem) || "Pro-Strata is not set up.")
    : kind === "vllm"
    ? "No engine yet: " + String((llama.vllm && llama.vllm.problem) || "vLLM is not set up.")
    : kind === "not-found"
    ? "No engine yet: llama-server was not found on this computer. Set where it is under Engine paths."
    : "No engine yet. PROMPIT runs your models on this computer with llama-server: choose one under ENGINE.";
  wrap.appendChild(say);
  const btn = (words, title, act) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn sm mo-use";
    b.textContent = words;
    b.title = title;
    b.onclick = act;
    return b;
  };
  wrap.appendChild(btn("Open ENGINE", "Open the engine settings, where the engine for this project is chosen", (ev) => {
    // Kept from the page's click handler, which closes the engine settings on any click outside them.
    ev.stopPropagation();
    if ($("engine-panel").classList.contains("hidden")) toggleEngine(ev);
    setEngineType("text");
  }));
  wrap.appendChild(document.createTextNode(" "));
  wrap.appendChild(btn("Engine paths", "Where llama-server and your models folder are", () => openLlamaSettings()));
  host.appendChild(wrap);
}

/* The reader's selection kept through a redraw. Every way of drawing the chat (renderChat, drawChat, the streaming redraw,
 * appendSysTurn) puts new nodes where the old ones were, and the browser then moves an end of the selection that was in
 * a removed node to the start of what held it: a drag begun at the end of a sentence went on from the start of its
 * paragraph, or of the whole chat. So each end is noted first as its turn (data-i), the chain of drawn pieces under it
 * (reconcile's __kind and __id, which stay the same across draws while the text above may not, as the THINKING count
 * grows) and a character count inside the last one, and put back after. An end that cannot be found again (its turn or
 * piece is gone) leaves the selection as the browser left it. Text only: nothing here reads or writes markup. */
function chatSelPoint(host, node, off) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  const turn = el && el.closest(".turn");
  if (!turn || turn.parentElement !== host || turn.dataset.i === undefined) return null;
  const path = [];
  let block = null;
  for (let n = el; n && n !== turn; n = n.parentElement) {
    if (n.__id === undefined) continue;
    path.unshift(n.__kind + "\u0000" + n.__id);
    if (!block) block = n;
  }
  const r = document.createRange();
  r.selectNodeContents(block || turn);
  r.setEnd(node, off);
  return { i: turn.dataset.i, path, c: r.toString().length };
}
/** The drawn piece `key` one level under `scope`: its nearest drawn ancestor is `scope` itself (or, at the top, none
 *  inside the turn), so a piece nested deeper with the same name is never taken for it. */
function chatSelPiece(scope, key, turn) {
  if (!scope) return null;
  for (const n of scope.querySelectorAll("*")) {
    if (n.__id === undefined || n.__kind + "\u0000" + n.__id !== key) continue;
    let up = n.parentElement;
    while (up && up !== scope && up !== turn && up.__id === undefined) up = up.parentElement;
    if (up === scope || (scope === turn && up === turn)) return n;
  }
  return null;
}
function chatSelFind(host, p) {
  let turn = null;
  for (const n of host.children) if (n.dataset.i === p.i) { turn = n; break; }
  let block = turn;
  for (const key of p.path) block = chatSelPiece(block, key, turn);
  if (!block) return null;
  const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let n, c = 0, last = null;
  while ((n = w.nextNode())) {
    if (c + n.data.length >= p.c) return [n, p.c - c];
    c += n.data.length; last = n;
  }
  return last ? [last, last.data.length] : null;
}
/** Where the selection is, when both its ends are in the chat and nothing outside it (the message box) holds the focus. */
function chatSelSave() {
  const host = $("stream"), sel = window.getSelection();
  if (!host || !sel || !sel.rangeCount || !host.contains(sel.anchorNode) || !host.contains(sel.focusNode)) return null;
  const f = document.activeElement;
  if (f && f !== document.body && !host.contains(f)) return null;
  try {
    const a = chatSelPoint(host, sel.anchorNode, sel.anchorOffset), z = chatSelPoint(host, sel.focusNode, sel.focusOffset);
    return a && z ? { a, z } : null;
  } catch (e) { return null; }
}
function chatSelPut(kept) {
  if (!kept) return;
  const host = $("stream"), sel = window.getSelection();
  if (!host || !sel) return;
  try {
    const a = chatSelFind(host, kept.a), z = chatSelFind(host, kept.z);
    if (!a || !z) return;
    if (sel.anchorNode === a[0] && sel.anchorOffset === a[1] && sel.focusNode === z[0] && sel.focusOffset === z[1]) return;
    sel.setBaseAndExtent(a[0], a[1], z[0], z[1]);
  } catch (e) { /* the selection stays as the browser left it */ }
}

function renderChat() {
  chatPace.cancel();   // this draws everything, the streaming turn included
  const host = $("stream"), t = AT();
  // Only turns that were not on screen a moment ago get the entrance
  // animation; a full re-render must not make the whole history jump.
  // Next version: and none when older messages left the top since the last draw (renderedCut), as before.
  const freshFrom = (renderedTab === activeId && renderedCount >= 0 && !renderedCut) ? renderedCount : Number.MAX_SAFE_INTEGER;
  const sameTab = renderedTab === activeId;
  const stick = !sameTab || following(t);
  // Clearing the host clamps scrollTop to 0. Without restoring it, any full
  // render — a NOTICE, an ERROR, DONE — threw an operator who had scrolled up
  // to re-read something straight to the top of the conversation.
  const keepTop = sameTab && !stick ? host.scrollTop : -1;
  renderedTab = activeId; renderedCount = t ? t.messages.length : -1; renderedBase = t ? msgSeq(t, 0) : 0; renderedCut = false;
  renderedWork = workView();
  // Only within the same chat: a turn of another folder can carry the same number.
  const selKept = sameTab ? chatSelSave() : null;
  host.innerHTML = "";
  if (!t) { renderModeEmpty(host); return; }
  renderChat.emptyKind = chatEmptyKind();
  if (!t.messages.length) { renderChatEmpty(host, renderChat.emptyKind); return; }
  // Next version: one quiet line at the top when older messages may have left (chatAtLimit). Text only.
  if (chatAtLimit(t)) host.appendChild(chatTopLine(t));
  t.messages.forEach((msg, i) => { host.appendChild(turnEl(t, i, i >= freshFrom).turn); });
  pgSync(t);
  chatSelPut(selKept);
  if (stick) scrollToBottom(host);
  else if (keepTop >= 0) host.scrollTop = keepTop;
  updateJump();
}

/** Next version: the quiet line at the top of a chat older messages may have left (chatAtLimit). Its data-i is -1: it is
 *  no message's turn. */
function chatTopLine(t) {
  return sysTurnEl(t, { role: "system", content: "A chat keeps its last "
    + chatKeep.messages + " messages, up to " + chatKeep.chars.toLocaleString("en-US") + " characters; older ones are not kept, here or when it is saved." }, -1, Number.MAX_SAFE_INTEGER).turn;
}

/** The turn of message `i` of `t` (next version: the ONE drawing of a turn, used by renderChat for every turn and by
 *  drawChat and appendSysTurn for the turns that changed, so the two ways of drawing cannot differ). `fresh`: it was not on
 *  screen a moment ago, so it gets the entrance animation. Answers { turn }; a turn of PROMPIT's card is drawn folded, and
 *  pgSync, run after every draw, sets each card's state and count. The turn remembers which message it was drawn for, and whether that
 *  message was still being written (__msg, __live: on the node only, never on the message), so drawChat can tell what is
 *  still right on screen. */
function turnEl(t, i, fresh) {
  const msg = t.messages[i], seq = msgSeq(t, i);
  let turn;
  if (msg.role === "system" || (msg.role === "note" && msg.compact)) {
    // Next version, PEP COMPACT AT: a compaction note is drawn as the HANDOFF NOTE card is, in a PROMPIT turn (sysTurnEl).
    turn = sysTurnEl(t, msg, i, fresh ? i : Number.MAX_SAFE_INTEGER).turn;
  } else if (msg.role === "note") {
    // PROMPIT's PERSISTENT voice: stored in the transcript server-side, so
    // unlike a system line it survives a reload and rides in the export.
    // Each line's title in green and the rest in grey (noteLines). Next version: in PROMPIT's card (pgClass), whole.
    turn = document.createElement("div");
    turn.className = "turn notemsg" + pgClass(t, i) + (fresh ? " fresh" : "");
    turn.dataset.i = String(seq);
    if (pgHeadAt(t, i)) turn.appendChild(pgBar(turn, msg));
    const body = document.createElement("div");
    body.className = "notebody";
    noteLines(body, msg.content);
    turn.appendChild(body);
  } else {
    turn = document.createElement("div");
    turn.className = "turn " + (msg.role === "user" ? "user" : "ai")
      + (fresh ? " fresh" : "");
    turn.dataset.i = String(seq);
    // No YOU / PROMPIT labels any more: your messages sit against the right and
    // everything PROMPIT produces runs down the left, so the side says who is
    // speaking and a label would only repeat it.
    const holder = msg.role === "user" ? document.createElement("div") : turn;
    const body = document.createElement("div");
    if (msg.role === "user") {
      holder.className = "bubble";
      // Copy your own prompt back out — to re-send it with a tweak, or to keep
      // it. The exact stored text, never what the DOM happens to render. It
      // rides on the bubble now that there is no header row to hang it on.
      holder.appendChild(makeCopyButton("turncopy", "Copy this message",
        () => msg.content, () => selectText(body)));
    }
    body.className = "mbody";
    // Stable across re-renders: the message's sequence number in THIS tab's
    // transcript (msgSeq). The fold memory is keyed off it, so a block the
    // reader opened stays open as tokens continue to arrive, and as older
    // turns leave the top.
    body.dataset.foldkey = activeId + "#" + seq;
    const shaped = renderBody(body, msg.content, !!msg.streaming, msg.role === "assistant" ? msg.think : "", msg.role === "assistant" ? msg.parts : undefined, msg.role === "assistant" ? msg.liveTool : null, msg.role === "assistant" && workView(), msg.role === "assistant" ? msg.acts : undefined);
    // Pump: Handoff note drawn like the Compacted card: a finished reply that is a handoff note and nothing else (one card
    // drawn, so no reasoning either, and no chips) is drawn as the Compacted card's turn is, by the same code (sysTurnEl),
    // under PROMPIT's label; its card keeps the key it has here. A reply that holds a note beside anything else stays here.
    if (msg.role === "assistant" && !msg.streaming && !msg.chips && shaped.length === 1 && shaped[0].kind === "handoff") {
      turn = sysTurnEl(t, msg, i, fresh ? i : Number.MAX_SAFE_INTEGER, shaped[0]).turn;
      turn.__msg = msg;
      turn.__live = false;
      return { turn };
    }
    holder.appendChild(body);
    if (msg.chips) {
      for (const c of msg.chips) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = c;
        holder.appendChild(chip);
      }
    }
    // AUD: a finished reply can be read aloud by the audio model, once it is set up.
    if (msg.role === "assistant" && !msg.streaming && audSpeaks()) turn.appendChild(sayButton(activeId + "#" + seq, () => msg.content));
    if (msg.role === "user") turn.appendChild(holder);
  }
  turn.__msg = msg;
  turn.__live = !!msg.streaming;
  return { turn };
}

/** One PROMPIT turn (v12.69: shared by renderChat and appendSysTurn, P6). Next version: a line is a turn of one of
 *  PROMPIT's cards (pgClass, pgSync), whole inside it: its notes' green card, or its alerts' red one for an error. A
 *  HANDOFF NOTE card PROMPIT wrote is drawn whole, outside any card, as before. */
function sysTurnEl(t, msg, i, freshFrom, note) {
  // PROMPIT's own voice, in the conversation rather than beside it.
  //
  // These used to be an 11.5px grey hairline that read as chrome, so the
  // things PROMPIT most needs you to take in — a refused write, a crash, why
  // a handoff fired — were the least legible text on the screen. They are
  // now an ordinary turn in the ordinary body font.
  //
  // Which means they need a LABEL. The side of the column separates you
  // from the model, but PROMPIT speaks down the same left edge as the model
  // does, and an unlabelled line in the model's own font would read as
  // something the model said. Hence "PROMPIT", and only here: user and
  // assistant turns still go unlabelled, because for those the side is
  // enough.
  //
  // The label is dropped when the line before it was also PROMPIT's. A finish
  // line reports one message per check, so a label on each would print
  // "PROMPIT" five times down a run of five sentences from the same speaker.
  // Next version: PROMPIT's lines are its cards, which carry the label once (pgBar), so the label of a line outside a card
  // (a HANDOFF NOTE card PROMPIT wrote, in its red turn) is dropped only after another such line.
  const card = i >= 0 && pgFolds(msg);
  const contiguous = !card && !!msg.err && i > 0 && t.messages[i - 1].role === "system" && !!t.messages[i - 1].err && !pgFolds(t.messages[i - 1]);
  // Next version: keyed by the message's sequence number (msgSeq); the line at the top of the chat (i -1) is no message's.
  const seq = i < 0 ? i : msgSeq(t, i);
  const turn = document.createElement("div");
  turn.className = "turn sys" + (msg.err ? " err" : "") + (card ? pgClass(t, i) : "")
    + (contiguous ? " cont" : "") + (i >= freshFrom ? " fresh" : "");
  turn.dataset.i = String(seq);
  const who = document.createElement("div");
  who.className = "sysfrom";
  who.textContent = "PROMPIT";
  const body = document.createElement("div");
  body.className = "mbody";
  // Same builder as every other message, so a backticked path in a refusal
  // renders as inline code and the escaping is the one path that has been
  // audited. Never streaming: a system line is complete when it is pushed.
  body.dataset.foldkey = activeId + "#" + seq;
  // Next version: a handoff note PROMPIT wrote itself is a folded HANDOFF NOTE card in place of the line, in this same
  // turn; its summary is the line's words. Every other line is drawn as before.
  const compact = msg.role === "note" && msg.compact ? msg.compact : null;
  // Pump: Handoff note drawn like the Compacted card: titled as the Compacted card is, with the counts of its lists that
  // are not zero ("Handoff note: 2 done, 3 next, 1 blocked"); DONE's count is the run's, as the line says it (a first item
  // "(and N earlier item(s) done, not listed)" stands for N). No separate summary.
  if (msg.handoff) body.appendChild(buildHandoff({ kind: "handoff", id: "h", key: body.dataset.foldkey + ":h",
    label: handoffTitleOf(msg.handoff), text: handoffListText(msg.handoff), sum: "", streaming: false, mech: true }));
  // Pump: Handoff note drawn like the Compacted card: a model's reply that is a handoff note and nothing else (turnEl),
  // its card as renderBody shaped it, here in place of the model's turn.
  else if (note) body.appendChild(buildHandoff({ ...note, mech: true }));
  // Next version, PEP COMPACT AT: the note of a compaction, one folded card titled by its count, opening to the summary
  // as plain text (textContent, in patchHandoff).
  else if (compact) body.appendChild(buildHandoff({ kind: "handoff", id: "h", key: body.dataset.foldkey + ":h",
    label: "Compacted: " + compact.turns + " earlier turn(s)", text: String(compact.summary), sum: "", streaming: false, mech: true }));
  else renderBody(body, msg.content, false, "");
  if (card) { if (pgHeadAt(t, i)) turn.appendChild(pgBar(turn, msg)); }
  else if (!contiguous) turn.appendChild(who);
  turn.appendChild(body);
  return { turn, body };
}

/* PROMPIT'S CARDS (next version). PROMPIT's own lines and its saved notes, one after another, are one card on PROMPIT's
   rail: folded, one slim line (the fold mark, PROMPIT, the first line cut short, "N notes"); opened, every message whole,
   each drawn by its own builder as before. Its errors (refusals, failures, the engine's crash lines) one after another are
   a card of their own, the same line in the error's red rail and sign, showing the LATEST alert and "N alerts". A reply,
   a prompt or a card of the other colour ends a card: green and red never share one. Each message keeps its own turn
   (turnEl), so the screen and the messages stay one to one; the first turn carries the card's line (pgBar) and pgSync
   sets the state, count and (red) latest alert of every card after each draw. DRAWING ONLY: nothing saved, sent,
   exported or audited changes, and no field is added to a message. */
/** Whether message `m` folds into one of PROMPIT's cards: its own line (an error too; not a HANDOFF NOTE card) or a saved
 *  note. */
function pgFolds(m) { return !!m && ((m.role === "system" && !m.handoff) || (m.role === "note" && !m.compact)); }
/** Next version, PEP COMPACT AT: a note's compaction record when it is one ({ summary, turns }), else null. Data from the
 *  server: only a text summary and a whole count from 1 are taken (the live event's note is checked with it). */
function pepCompactOf(m) {
  const c = m && m.role === "note" ? m.compact : null;
  return c && typeof c.summary === "string" && c.summary && Number.isSafeInteger(c.turns) && c.turns >= 1 ? c : null;
}
/** Whether message `i` of `t` starts a card: the message before it does not fold into one, or folds into the other
 *  colour's (an error's card is red, every other green). */
function pgHeadAt(t, i) { return !(i > 0 && pgFolds(t.messages[i - 1]) && !!t.messages[i - 1].err === !!t.messages[i].err); }
/** The classes of a turn of PROMPIT's card; drawn folded, pgSync opens it. */
function pgClass(t, i) { return " pg " + (pgHeadAt(t, i) ? "pghead" : "pgmem") + " pgshut"; }
/** The card's line, on its first turn: a real button (Enter and Space), the whole line the control. The first line of
 *  the first message is drawn by the builders the chat already uses (inlineText escapes its own input; noteLines is text
 *  only); "N notes" or "N alerts", and a red card's latest alert, are pgSync's. */
function pgBar(turn, msg) {
  const bar = document.createElement("button");
  bar.type = "button";
  bar.className = "pgbar";
  bar.setAttribute("aria-expanded", "false");
  const mark = document.createElement("span");
  mark.className = "foldmark";
  mark.textContent = "▾";
  const who = document.createElement("span");
  who.className = "sysfrom";
  who.textContent = "PROMPIT";
  const sum = document.createElement("span");
  sum.className = "pgsum";
  const first = String(msg.content || "").split("\n").find((l) => l.trim()) || "";
  if (msg.role === "note") noteLines(sum, first);
  else sum.innerHTML = inlineText(first);
  const count = document.createElement("span");
  count.className = "pgcount";
  bar.append(mark, who, sum, count);
  bar.onclick = () => pgToggle(turn);
  turn.__pgbar = bar; turn.__pgcount = count; turn.__pgsum = sum; turn.__pgsumOf = msg;
  return bar;
}
/** The reader's click on a card's line: opened or folded, remembered for that card (PG_OPEN), and drawn in place. */
function pgToggle(turn) {
  const t = AT();
  if (!t || renderedTab !== t.id || !turn.isConnected) return;
  const key = t.id + "#" + turn.dataset.i;
  if (PG_OPEN.has(key)) PG_OPEN.delete(key);
  else {
    if (PG_OPEN.size > 200) PG_OPEN.clear();   // bounded, as GRP_OPEN: past what a reader opens by hand
    PG_OPEN.set(key, Number(turn.dataset.i));
  }
  pgSync(t);
}
/** Every card on screen in step: each turn of a card folded or not by PG_OPEN, the line's aria-expanded and title,
 *  "N notes" (green) or "N alerts" (red) when it holds more than one, and on a red card's line the first line of its
 *  latest alert (inlineText, as pgBar draws it). Run after every draw (renderChat, drawChat, appendSysTurn), so a card a
 *  line joins changes in place. Cheap: classes and text only, nothing measured. */
function pgSync(t) {
  if (!t || t !== AT()) return;
  let head = null, nodes = [];
  const end = () => {
    if (!head) return;
    const key = t.id + "#" + head.dataset.i, open = PG_OPEN.has(key);
    if (open) PG_OPEN.set(key, Number(nodes[nodes.length - 1].dataset.i));
    for (const node of nodes) node.classList.toggle("pgshut", !open);
    const red = head.classList.contains("err"), what = red ? "alerts" : "notes";
    const bar = head.__pgbar, words = nodes.length > 1 ? nodes.length + " " + what : "";
    if (bar) {
      bar.setAttribute("aria-expanded", String(open));
      bar.title = (open ? "Fold" : "Open") + " PROMPIT's " + what;
      if (head.__pgcount.textContent !== words) head.__pgcount.textContent = words;
      // A red card's line shows its LATEST alert: drawn again only when that changed (an alert joined, or one left).
      const latest = nodes[nodes.length - 1].__msg;
      if (red && latest && head.__pgsumOf !== latest) {
        head.__pgsum.innerHTML = inlineText(String(latest.content || "").split("\n").find((l) => l.trim()) || "");
        head.__pgsumOf = latest;
      }
    }
    head = null; nodes = [];
  };
  for (const node of $("stream").children) {
    if (node.classList.contains("pghead")) { end(); head = node; nodes = [node]; }
    else if (head && node.classList.contains("pgmem")) nodes.push(node);
    else end();
  }
  end();
}

/** A note's title: what comes before the first ": " of a line, when it starts with a capital and is short and plain
 *  ("LOOP METRICS", "SPEED", "Outcome (WATCH)"). A line without one is all value. */
const NOTE_TITLE_RE = /^([A-Z][A-Za-z0-9 ()/-]{0,39}):(?= |$)/;
/** A note's text into `box`, line by line: each title (and its colon) in a .notekey span, the rest as text with green
 *  dot separators (sepNodes). Text nodes only, never markup, so nothing in a note can become HTML. A CUT OFF note quotes
 *  the operator's own request, so its dots stay plain. */
function noteLines(box, content) {
  const quotes = /^CUT OFF:/.test(String(content));
  const rest = (s) => (quotes ? [document.createTextNode(s)] : sepNodes(s));
  String(content).split("\n").forEach((line, n) => {
    if (n) box.appendChild(document.createTextNode("\n"));
    const m = NOTE_TITLE_RE.exec(line);
    if (!m) { box.append(...rest(line)); return; }
    const key = document.createElement("span");
    key.className = "notekey";
    key.textContent = m[0];
    box.appendChild(key);
    box.append(...rest(line.slice(m[0].length)));
  });
}

/** v12.69 (P6): one new PROMPIT turn drawn on its own. A notice used to rebuild the whole transcript, on every notice of a
 *  long run. Only when the screen holds exactly the turns before it: `closedIdx` is an assistant turn sysLine just ended
 *  (drawn again, next version whole, as every draw shows a finished reply), `splicedIdx` an empty one it dropped (its node
 *  removed). Anything else, or anything not where it should be, answers false and the caller draws what changed
 *  (drawChat), or everything. */
function appendSysTurn(t, closedIdx, splicedIdx) {
  const host = $("stream");
  if (t !== AT() || renderedTab !== activeId || renderedCut || host.querySelector(":scope > .empty")) return false;
  const i = t.messages.length - 1, msg = t.messages[i];
  if (!msg || msg.role !== "system") return false;
  if (renderedBase !== msgSeq(t, 0) || renderedCount !== t.messages.length - 1 + (splicedIdx >= 0 ? 1 : 0)) return false;
  const stick = following(t);
  const selKept = chatSelSave();
  if (splicedIdx >= 0) {
    if (splicedIdx !== i) return false;
    const gone = host.querySelector('.turn[data-i="' + msgSeq(t, splicedIdx) + '"]');
    if (!gone || gone !== host.lastElementChild) return false;
    gone.remove();
  }
  if (closedIdx >= 0) {
    const old = host.querySelector('.turn[data-i="' + msgSeq(t, closedIdx) + '"]');
    if (!t.messages[closedIdx] || !old) return false;
    old.replaceWith(turnEl(t, closedIdx, false).turn);
  }
  chatPace.cancel();   // a streaming redraw still queued would otherwise draw everything again
  host.appendChild(turnEl(t, i, true).turn);
  renderedCount = t.messages.length;
  pgSync(t);   // next version: a line that joins a card on screen changes it in place
  chatSelPut(selKept);
  if (stick) scrollToBottom(host);
  updateJump();
  return true;
}

/** Next version: the chat on screen brought in step with t.messages WITHOUT drawing it all again. renderChat cleared the
 *  stream and drew every turn, twice per reply: about half a second at the 400-message cap, measured. Only what changed is
 *  touched now: the turns that left the top (trimChat) are taken off, the line at the top goes in when older messages
 *  first leave, a turn drawn while its message was still being written (or being written now) is drawn again, the turns
 *  past the end are taken off, and the new ones are added at the end. Each through turnEl, the one drawing of a turn, so
 *  the screen is what renderChat would draw from the same messages (a test compares the two after every event). A
 *  reader scrolled up keeps the turn they were reading where it was; one at the bottom stays at the bottom. Anything it
 *  cannot account for (another folder drawn, the empty page, a turn that is not the message it was drawn for) answers
 *  false, and the caller draws everything. */
function drawChat(t) {
  const host = $("stream");
  if (!t || t !== AT() || renderedTab !== activeId || renderedCount < 0 || renderedWork !== workView() || !t.messages.length) return false;
  const base = msgSeq(t, 0), cut = base - renderedBase;
  if (cut < 0) return false;
  const kids = host.children;
  const top = kids.length && kids[0].dataset.i === "-1" ? kids[0] : null;
  const off = top ? 1 : 0;
  if (kids.length - off !== renderedCount) return false;
  // Each message's turn still right on screen, or null (drawn again): the same message, and not drawn while it was being
  // written. From the first turn that is not its message on, nothing is kept (a message left from the end).
  const keep = new Array(t.messages.length).fill(null);
  for (let i = 0; i < t.messages.length; i++) {
    const j = cut + i;
    if (j >= renderedCount) break;
    const node = kids[off + j];
    if (node.__msg !== t.messages[i]) break;
    // A PROMPIT turn's label, and whether it starts a card, depend on the turn before it, which may just have left the top.
    if (node.__live || i === t.streamIdx || (i === 0 && cut > 0 && (t.messages[0].role === "system" || t.messages[0].role === "note"))) continue;
    keep[i] = node;
  }
  chatPace.cancel();   // this draws the streaming turn too
  const stick = following(t);
  const selKept = chatSelSave();
  // A reader scrolled up: the first turn they can see that stays, and where it is, to be put back there.
  let anchor = null, at = 0;
  if (!stick) {
    const view = host.getBoundingClientRect().top;
    for (const node of keep) if (node && node.getBoundingClientRect().bottom > view) { anchor = node; at = node.getBoundingClientRect().top; break; }
  }
  const fresh = renderedCut ? Number.MAX_SAFE_INTEGER : renderedCount;   // as renderChat: none after a cut
  const kept = new Set(keep.filter(Boolean));
  // Off the screen first, every turn not kept: it left the top, left the end, or is drawn again below.
  for (const node of [...kids].slice(off)) if (!kept.has(node)) node.remove();
  // The line at the top, when older messages may have left.
  const wantTop = chatAtLimit(t);
  if (wantTop && !top) host.insertBefore(chatTopLine(t), host.firstChild);
  else if (!wantTop && top) top.remove();
  // Then every message in order: a kept turn stays, any other is drawn and put after the turn before it.
  let prev = wantTop ? host.firstChild : null;
  for (let i = 0; i < t.messages.length; i++) {
    if (keep[i]) { prev = keep[i]; continue; }
    const { turn } = turnEl(t, i, i >= fresh);
    host.insertBefore(turn, prev ? prev.nextSibling : host.firstChild);
    prev = turn;
  }
  renderedBase = base; renderedCount = t.messages.length; renderedCut = false;
  pgSync(t);
  chatSelPut(selKept);
  if (stick) scrollToBottom(host);
  else if (anchor && anchor.isConnected) host.scrollTop += anchor.getBoundingClientRect().top - at;
  updateJump();
  return true;
}
/** What changed in the chat on screen drawn (drawChat), or, when that cannot be done, all of it (renderChat). */
function chatChanged(t) { if (!drawChat(t)) renderChat(); }

/* Streaming used to re-render the WHOLE transcript on every animation frame:
   quadratic as the conversation grew, and it destroyed the operator's text
   selection, forced the view back to the bottom, and swallowed clicks on the
   buttons it kept replacing. Only the message being streamed is rebuilt now. */
function renderStreamingMessage() {
  const t = AT(), host = $("stream");
  if (!t || t.streamIdx < 0 || t.streamIdx >= t.messages.length) { renderChat(); return; }
  // Next version: a screen out of step is brought in step (drawChat draws the streaming turn too), not drawn whole.
  if (renderedTab !== activeId || renderedCount !== t.messages.length || renderedBase !== msgSeq(t, 0) || renderedCut) { chatChanged(t); return; }
  const body = host.querySelector('.turn[data-i="' + msgSeq(t, t.streamIdx) + '"] .mbody');
  if (!body) { renderChat(); return; }
  const stick = following(t);
  const m = t.messages[t.streamIdx];
  const selKept = chatSelSave();
  renderBody(body, m.content, !!m.streaming, m.think, m.parts, m.liveTool, workView(), m.acts);
  chatSelPut(selKept);
  // ONLY when the reader is already at the bottom. Nothing is written to
  // scrollTop otherwise, and that is the whole fix for "I cannot scroll while
  // it is generating".
  //
  // This used to restore a scrollTop captured at the top of the frame whenever
  // the reader had scrolled away. A wheel gesture is animated by the browser
  // across several frames; writing scrollTop at 60fps cancelled that animation
  // every time, so the view fought back, jumped, and felt stuck — which is
  // exactly how it was described. It had nothing to do with the folded blocks.
  //
  // The restore existed because renderChat used to clear the container, which
  // clamps scrollTop to 0. renderBody RECONCILES now (§4.2h) — the nodes above
  // the caret are not replaced and the height never passes through zero — so
  // the browser's own scroll anchoring holds the reader's position without
  // help, and holds it better than a captured pixel offset could.
  if (stick) scrollToBottom(host);
  updateJump();
}

/* A streaming redraw is PACED (v11.92): at most one every STREAM_MIN_GAP_MS,
 * or four times its own last cost if that is longer (capped at
 * STREAM_MAX_GAP_MS), and always a last one after the final token. It used to
 * run once per token, as often as the screen refreshes. Measured on 25
 * September 2026, the page was never the heavy part of a run; the model keeps
 * the graphics card busy and every window on it stutters. Each redraw is still
 * a paint on that card, and a few dozen a second buy nothing a reader can see.
 * The first token after a pause is drawn at once. A full render cancels a
 * pending one, which would otherwise draw the same state twice. */
const STREAM_MIN_GAP_MS = 66;
const STREAM_MAX_GAP_MS = 250;
function pacedRedraw(draw) {
  let queued = false, gen = 0, last = -Infinity, cost = 0, timer = 0;
  const fire = (g) => requestAnimationFrame(() => {
    if (g !== gen) return;
    queued = false;
    const t0 = performance.now();
    draw();
    last = performance.now();
    cost = last - t0;
  });
  return {
    soon() {
      if (queued) return;
      queued = true;
      const g = gen;
      const wait = last + Math.min(STREAM_MAX_GAP_MS, Math.max(STREAM_MIN_GAP_MS, cost * 4)) - performance.now();
      if (wait > 0) timer = setTimeout(() => { timer = 0; fire(g); }, wait);
      else fire(g);
    },
    cancel() {
      gen++;
      queued = false;
      if (timer) { clearTimeout(timer); timer = 0; }
    },
  };
}
function drawStreamingTurn() { renderStreamingMessage(); updateCounters(); }
const chatPace = pacedRedraw(drawStreamingTurn);
function renderChatSoon() { chatPace.soon(); }

