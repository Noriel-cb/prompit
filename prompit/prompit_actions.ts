// prompit_actions.ts
// The action parser: what a model reply asks for, as data. Pure; it executes nothing.
//
// Moved out of prompit_server.ts byte-for-byte (v11.51). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

// --- Action parsing + loop helpers (pure, exported for tests) --------------
/** A `read` request. `from`/`to` are 1-based inclusive line numbers; both null
 *  means the whole file. Ranged reads exist because on a limited context a
 *  whole-file read of anything substantial is unaffordable AND useless: a
 *  700-line source file costs 20,000 tokens whole, and the excerpt that fits
 *  shows a tenth of it. */
export interface ReadRequest { rel: string; from: number | null; to: number | null }

/** A `patch` request: replace lines [from, to] of `rel` with `content`.
 *
 *  The point is the REPLY budget, not the prompt. Changing one function in a
 *  700-line file meant re-emitting all 700 — 19,993 tokens, more than the reply
 *  allowance for most of a cycle — so large files were effectively immutable to
 *  the loop. A patch of the same edit costs about 1,100. */
/** A patch: by LINE RANGE (`from`/`to`, 1-based inclusive) or, since v11.20,
 *  by TEXT (`find` set, from/to 0): the block quotes the exact lines to
 *  replace, and PROMPIT applies it only where that text occurs exactly once.
 *  Models quote text far more reliably than they count lines, and a text
 *  patch cannot land on the wrong lines after an earlier patch moved them. */
/** `hunk` is the quoted form's raw body (v11.76): the loop splits it against
 *  the FILE, because a marker line inside the quoted text is only telling
 *  once the file is in hand. `find` and `content` are the first split. */
export interface PatchRequest {
  rel: string; from: number; to: number; content: string; find?: string; hunk?: string;
  /** A QUOTED hunk sent under a ranged header (v12.5): the range only picks
   *  among repeats of the quoted text, and is never written against. */
  within?: { from: number; to: number };
}

/* ---- native tool calls (v11.20) -------------------------------------------
 *
 * Open models trained on tool calling emit `tool_calls`; until now PROMPIT
 * only nudged them back to fences. Now the loop DECLARES its verbs as tool
 * schemas and accepts the engine's tool_calls — mapped, one call at a time,
 * onto the SAME fenced text the model could have written, which then goes
 * through the ONE parser and the one guard set. There is no second executor:
 * a native call cannot reach anything a fence cannot, because it becomes a
 * fence before anything looks at it. Fences stay accepted, so a model that
 * ignores the schemas loses nothing.
 */
export const LOOP_TOOLS: unknown[] = [
  { type: "function", function: { name: "write_file", description: "Write or replace a file with its COMPLETE contents, inside the project.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "patch_lines", description: "Replace lines from..to (1-based, inclusive, from a read this cycle) with content; content is never empty: to delete, use patch_text with an empty replace.", parameters: { type: "object", properties: { path: { type: "string" }, from: { type: "integer" }, to: { type: "integer" }, content: { type: "string" } }, required: ["path", "from", "to", "content"] } } },
  { type: "function", function: { name: "patch_text", description: "Replace the text `find` (whole lines copied, not typed, found once) with `replace`; empty replace deletes it. No line numbers needed.", parameters: { type: "object", properties: { path: { type: "string" }, find: { type: "string" }, replace: { type: "string" } }, required: ["path", "find", "replace"] } } },
  { type: "function", function: { name: "read_file", description: "Read a file with line numbers, whole or a line span.", parameters: { type: "object", properties: { path: { type: "string" }, from: { type: "integer" }, to: { type: "integer" } }, required: ["path"] } } },
  { type: "function", function: { name: "outline", description: "A file's declarations with line numbers, at a tenth of a read's cost.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "search", description: "Find text across the project (case-insensitive); returns path:line. glob limits it to matching files (src/**/*.ts); regex: true reads text as a pattern.", parameters: { type: "object", properties: { text: { type: "string" }, glob: { type: "string" }, regex: { type: "boolean" } }, required: ["text"] } } },
  { type: "function", function: { name: "find_files", description: "List the project's file paths matching a glob (src/**/*.test.js, *.md).", parameters: { type: "object", properties: { glob: { type: "string" } }, required: ["glob"] } } },
  { type: "function", function: { name: "list", description: "List a folder with sizes and modified times. Omit path for the project root.", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  { type: "function", function: { name: "sandbox", description: "Run one script from the project with no network and no shell; it may write only .prompit_run/.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "skill", description: "Load a saved instruction block by name.", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
  { type: "function", function: { name: "move", description: "Move a file. replace=true overwrites an existing destination deliberately.", parameters: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, replace: { type: "boolean" } }, required: ["from", "to"] } } },
  { type: "function", function: { name: "copy", description: "Copy a file. replace=true overwrites an existing destination deliberately.", parameters: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, replace: { type: "boolean" } }, required: ["from", "to"] } } },
  { type: "function", function: { name: "delete", description: "Delete one file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "view", description: "Attach one image (.png .jpg .gif .webp, up to 4 MB) to your next message. Needs a vision engine.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "tool", description: "Run an operator-registered tool listed under TOOLS in the opening, with its arguments (usually JSON).", parameters: { type: "object", properties: { name: { type: "string" }, args: { type: "string" } }, required: ["name"] } } },
  // v12.72: offered only when the operator lets models make images (the run filters it out otherwise, LOOP_TOOL_IMAGE).
  // v12.85: references (PNG pictures in the project the image model redraws from) and place (PNG pictures laid on the
  // result exactly as they are), as the IMAGES note in the opening says; both optional.
  { type: "function", function: { name: "make_image", description: "Make one image from a prompt (no < or >) and write it at path (.jpg; .png below 1024 or when placing). Size from the IMAGES list in the opening. Optional: references, PNGs in the project to redraw from; place, PNGs laid on the picture exactly as they are.", parameters: { type: "object", properties: { path: { type: "string" }, prompt: { type: "string" }, size: { type: "string" }, references: { type: "array", items: { type: "string" } }, place: { type: "array", items: { type: "object", properties: { path: { type: "string" }, at: { type: "string" }, width: { type: "number" } }, required: ["path"] } } }, required: ["path", "prompt"] } } },
  // v12.85: offered only when the operator lets models make videos (the run filters it out otherwise).
  // v12.85: start and end, PNG pictures in the project the video begins and ends on, when the VIDEOS note says it takes them.
  { type: "function", function: { name: "make_video", description: "Make one video from a prompt (no < or >) and write it at path (.webm). Size and length (seconds) from the VIDEOS list in the opening; it takes many minutes. Optional, when the VIDEOS note offers them: start and end, PNG frames in the project.", parameters: { type: "object", properties: { path: { type: "string" }, prompt: { type: "string" }, size: { type: "string" }, seconds: { type: "number" }, start: { type: "string" }, end: { type: "string" } }, required: ["path", "prompt"] } } },
  // AUD: offered only when the operator lets models transcribe (the run filters it out otherwise).
  { type: "function", function: { name: "transcribe", description: "Transcribe one audio file (.wav .mp3 .flac) in the project; the transcript is written beside it as <name>.transcript.txt and shown to you.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  // AUD: offered when the audio model is set up, its encoder can speak, and the operator has not unticked "Pump and Prop may make speech".
  { type: "function", function: { name: "make_speech", description: "Make one speech audio file (.wav) with the audio model from inline text or from a .txt/.md script in the project, and write it at path (.wav). Optional: text (words to speak directly), from (a .txt/.md file in the project to narrate instead of inline text), voice (female or male), language (code or auto).", parameters: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, from: { type: "string" }, voice: { type: "string" }, language: { type: "string" } }, required: ["path"] } } },
  // EMB: offered only when the operator lets models search by meaning (the run filters it out otherwise).
  { type: "function", function: { name: "meaning", description: "Find the passages in the project (and the operator's extra folders) closest in MEANING to a question, even when the words differ; returns path:lines, a score and the passage. Use search for an exact text.", parameters: { type: "object", properties: { question: { type: "string" }, count: { type: "integer" } }, required: ["question"] } } },
  { type: "function", function: { name: "task_complete", description: "Declare the task finished and verified. PROMPIT runs the finish line itself.", parameters: { type: "object", properties: {} } } },
];

/** Audit F3.2: `render` as a native call, offered only where the render verb is: the run adds it to its tool list once
 *  the render child's self-test has passed (withRenderTool), so a run without rendering is offered exactly what it was.
 *  It maps to the very fence a model types (toolCallToFence), so it reaches nothing that fence does not. Kept out of
 *  LOOP_TOOLS, which loopToolsFor filters, because whether rendering is on is known only after that list is made. */
export const RENDER_TOOL: unknown = { type: "function", function: { name: "render", description: "A real browser's report on one .html page of the project (errors, paint, overflow, clipping) as text, and a PNG. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, steps: { type: "array", items: { type: "string" }, description: 'optional, at most 10, before the report: click <selector>, type <selector> "text", key Enter, wait <ms>, assert_text <selector> "text"' } }, required: ["path"] } } };

/** The run's tool list with `render` added (audit F3.2), when `render` (the render child's self-test passed) and the
 *  list is sent at all; in place, because the request reads the same list each step. Once only. */
export function withRenderTool(tools: unknown[] | undefined, render: boolean): void {
  if (!tools || !render || tools.includes(RENDER_TOOL)) return;
  const at = tools.findIndex((t) => (t as { function?: { name?: string } }).function?.name === "task_complete");
  if (at < 0) tools.push(RENDER_TOOL); else tools.splice(at, 0, RENDER_TOOL);
}

/** Next version ("Pump: Record a page as a video"): `record_page` as a native call, offered only where the record verb is
 *  (withRecordTool, once the run knows the tick is on and both self-tests passed). It maps to the very fence a model types
 *  (toolCallToFence), so it reaches nothing that fence does not. */
export const RECORD_TOOL: unknown = { type: "function", function: { name: "record_page", description: "Record one .html page of the project as a video (.webm or .mp4) or a picture (.png) and write it at path. Size, length and the optional lines from the PAGE RECORDINGS note in the opening. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, page: { type: "string" }, size: { type: "string" }, seconds: { type: "number" }, sound: { type: "string" }, fps: { type: "number" }, at: { type: "string" } }, required: ["path", "page"] } } };

/** Video inspection and patch-like video editing tools, offered wherever browser encoding is available. */
export const VIDEO_INFO_TOOL: unknown = { type: "function", function: { name: "video_info", description: "Inspect a .webm or .mp4 video's metadata (dimensions, duration, fps, frames, codec, audio) and optionally extract a 6-frame contact sheet PNG (grid) or a single frame PNG (frame_at + frame_out) you can view or pass as make_video start/end. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, grid: { type: "string" }, frame_at: { type: "string" }, frame_out: { type: "string" } }, required: ["path"] } } };
export const EDIT_VIDEO_TOOL: unknown = { type: "function", function: { name: "edit_video", description: "Edit/patch an existing .webm or .mp4 video without regenerating it: trim, cut, replace a time range with a patch clip, concat clips with transitions, speed, crop/fit, burn SRT or inline captions, overlay PNGs, and keep/mute/mix/replace audio. Outputs .webm or .mp4; preserves native size and original audio by default. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, size: { type: "string" }, fps: { type: "number" }, trim: { type: "string" }, cuts: { type: "array", items: { type: "string" } }, replaces: { type: "array", items: { type: "string" } }, concats: { type: "array", items: { type: "string" } }, transition: { type: "string" }, speed: { type: "number" }, fit: { type: "string" }, crop: { type: "string" }, captions: { type: "string" }, cues: { type: "array", items: { type: "string" } }, caption_style: { type: "string" }, overlays: { type: "array", items: { type: "string" } }, audio: { type: "string" }, sound: { type: "string" }, fade: { type: "string" } }, required: ["path", "src"] } } };

/** The run's tool list with `record_page` added, when `on` and the list is sent at all; in place, as withRenderTool. */
export function withRecordTool(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on || tools.includes(RECORD_TOOL)) return;
  const at = tools.findIndex((t) => (t as { function?: { name?: string } }).function?.name === "task_complete");
  if (at < 0) tools.push(RECORD_TOOL); else tools.splice(at, 0, RECORD_TOOL);
}

/** Add `video_info` and `edit_video` to the run's tool list when browser encoding is available. */
export function withVideoEditTools(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on) return;
  for (const tool of [VIDEO_INFO_TOOL, EDIT_VIDEO_TOOL]) {
    if (tools.includes(tool)) continue;
    const at = tools.findIndex((t) => (t as { function?: { name?: string } }).function?.name === "task_complete");
    if (at < 0) tools.push(tool); else tools.splice(at, 0, tool);
  }
}

/** v12.72: the tools a run is offered. make_image only where the operator lets models make images (v12.73: IMAGE in the engine settings), so
 *  a run without it is offered exactly the tools v12.71 offered. AUD: transcribe likewise, only where models may transcribe.
 *  EMB: and meaning, only where models may search by meaning. v12.85: and make_video, only where models may make videos.
 *  AUD: and make_speech, only where the audio model can speak and models may make speech. */
export function loopToolsFor(images: boolean, audio = false, meaning = false, videos = false, speech = false): unknown[] {
  return LOOP_TOOLS.filter((t) => {
    const name = (t as { function?: { name?: string } }).function?.name;
    return (images || name !== "make_image") && (audio || name !== "transcribe") && (meaning || name !== "meaning") && (videos || name !== "make_video") && (speech || name !== "make_speech");
  });
}

/** A body the length-UNAWARE extractors cannot carry (v11.50).
 *
 *  `fenceFor` below is honest for file:/continue:, which extractFileFences
 *  reads with the opening length in hand. The tool, patch and search regexes
 *  never got that rule: each stops at the first bare three-backtick run
 *  whatever fence the mapper chose. So for those verbs a body containing a
 *  fence is not merely mis-fenced, it is SILENTLY CUT — and patch:<path>:N-M
 *  has no closing marker to fail on, so the fragment was written over the
 *  operator's lines. The mapper refuses instead: an unmappable call is
 *  reported to the model as an ignored action, which is the channel it
 *  already has for exactly this. */
export function fenceUnsafe(content: string): boolean {
  return /```/.test(content);
}

/** A fence longer than any backtick run inside `content`, so the body can
 *  never close it early (the v11.6 rule, applied by the mapper). */
export function fenceFor(content: string): string {
  let longest = 2;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(longest + 1);
}

/** One native call -> the fenced text it stands for, or a reason it could
 *  not be mapped. Paths are one line with no backticks, or the fence header
 *  itself could be forged; every other check is the parser's and the
 *  guards' business, exactly as for a fence the model typed. */
export function toolCallToFence(name: string, argsJson: string): { text: string } | { error: string } {
  let a: Record<string, unknown>;
  try { a = argsJson.trim() ? JSON.parse(argsJson) : {}; } catch { return { error: `${name}: arguments are not valid JSON` }; }
  if (!a || typeof a !== "object") return { error: `${name}: arguments must be an object` };
  const str = (k: string) => typeof a[k] === "string" ? a[k] as string : null;
  const int = (k: string) => Number.isInteger(a[k]) ? a[k] as number : null;
  const path = (k: string) => { const v = str(k); return v && v.trim() && !/[\r\n`]/.test(v) ? v.trim() : null; };
  const f3 = "```";
  switch (name) {
    case "write":
    case "write_file": { const p = path("path"), c = str("content"); if (!p || c === null) return { error: `${name} needs path and content` }; const f = fenceFor(c); return { text: `${f}file:${p}\n${c}\n${f}` }; }
    case "patch": {
      if (a.find !== undefined || a.replace !== undefined) return toolCallToFence("patch_text", argsJson);
      if (a.from !== undefined || a.to !== undefined) return toolCallToFence("patch_lines", argsJson);
      return { error: "patch needs path and either (find, replace) or (from, to, content)" };
    }
    case "patch_lines": { const p = path("path"), from = int("from"), to = int("to"), c = str("content"); if (!p || from === null || to === null || c === null) return { error: "patch_lines needs path, from, to, content" }; if (fenceUnsafe(c)) return { error: "patch_lines: the content contains a code fence, which this form cannot carry — send it as a file: block, or as patch_text" }; const f = fenceFor(c); return { text: `${f}patch:${p}:${from}-${to}\n${c}\n${f}` }; }
    case "patch_text": { const p = path("path"), find = str("find"), rep = str("replace"); if (!p || !find || rep === null) return { error: "patch_text needs path, find, replace" }; if (fenceUnsafe(find + rep)) return { error: "patch_text: the find or replace text contains a code fence, which this form cannot carry — send the whole file as a file: block" }; const f = fenceFor(find + rep); return { text: `${f}patch:${p}\n${HUNK_OPEN}\n${find}\n${HUNK_MID}\n${rep}\n${HUNK_CLOSE}\n${f}` }; }
    case "read":
    case "read_file": { const p = path("path"); if (!p) return { error: `${name} needs path` }; const from = int("from"), to = int("to"); const hasRange = /:\d+(?:\s*-\s*\d+)?$/.test(p); return { text: `${f3}read\n${p}${!hasRange && from !== null && to !== null ? `:${from}-${to}` : ""}\n${f3}` }; }
    case "outline": case "sandbox": case "view": case "delete": case "transcribe": case "render": {
      const p = path("path"); if (!p) return { error: `${name} needs path` };
      // T5 (media plan Wave 3): a render's steps, one a line after the page; each one line with no backticks, as a path is.
      const steps = name === "render" && a.steps !== undefined ? a.steps : undefined;
      if (steps !== undefined && (!Array.isArray(steps) || steps.length > 10 || steps.some((x) => typeof x !== "string" || !x.trim() || x.length > 300 || /[\r\n`]/.test(x)))) {
        return { error: "render: steps must be at most 10 one-line texts without backticks" };
      }
      return { text: `${f3}${name}\n${p}\n${steps?.length ? (steps as string[]).map((x) => x.trim()).join("\n") + "\n" : ""}${f3}` };
    }
    case "speak": {
      if (a.text === undefined && a.from === undefined && a.voice === undefined && a.language === undefined) {
        const p = path("path"); if (!p) return { error: "speak needs path" };
        return { text: `${f3}speak\n${p}\n${f3}` };
      }
      return toolCallToFence("make_speech", argsJson);
    }
    case "make_speech": {
      const p = path("path");
      if (!p) return { error: "make_speech needs path" };
      const text = str("text");
      const from = a.from === undefined || a.from === null || a.from === "" ? null : path("from");
      if (a.from !== undefined && a.from !== null && a.from !== "" && !from) return { error: "make_speech: from is the path of a .txt or .md file in the project" };
      const rawVoice = str("voice"), voice = rawVoice && rawVoice.trim() ? rawVoice.trim().toLowerCase() : null;
      if (voice && voice !== "female" && voice !== "male") return { error: "make_speech: voice must be female or male" };
      const rawLang = str("language"), lang = rawLang && rawLang.trim() ? rawLang.trim().toLowerCase() : null;
      if (lang && !/^(auto|en|ar|zh|da|nl|fi|fr|de|el|he|it|ja|ko|pl|pt|es|sv|tr)$/.test(lang)) return { error: "make_speech: language must be auto or a supported 2-letter code (such as en)" };
      // Shorthand: make_speech({ path: "notes/script.md" }) with no text/from narrates beside itself.
      if ((!text || !text.trim()) && !from && /\.(txt|md)$/i.test(p) && !voice && !lang) {
        return { text: `${f3}speak\n${p}\n${f3}` };
      }
      if (from && text && text.trim()) return { error: "make_speech: give either text or from, not both" };
      if (!from && (!text || !text.trim())) return { error: "make_speech needs text (or from, a .txt/.md file in the project)" };
      if (from && !/\.(txt|md)$/i.test(from)) return { error: "make_speech: from must be a .txt or .md file in the project" };
      if (text && fenceUnsafe(text)) return { error: "make_speech: the text contains a code fence, which this form cannot carry" };
      const body = from ? `from: ${from}` : text!.trim();
      const f = fenceFor(body);
      return { text: `${f}speech:${p}${voice ? " " + voice : ""}${lang ? " " + lang : ""}\n${body}\n${f}` };
    }
    case "list": { const p = path("path") ?? "."; return { text: `${f3}list\n${p}\n${f3}` }; }
    case "search": {
      const t = str("text"); if (!t || !t.trim()) return { error: "search needs text" }; if (fenceUnsafe(t)) return { error: "search: the text contains a code fence, which this form cannot carry" };
      // T3: a glob goes on the fence line, a pattern as the body's `regex:` line (one line).
      const g = typeof a.glob === "string" ? a.glob.trim() : "";
      if (/[`\r\n]/.test(g)) return { error: "search: the glob is one line without backticks" };
      const rx = a.regex === true;
      if (rx && /[\r\n]/.test(t.trim())) return { error: "search: a pattern is one line" };
      const f = fenceFor(t); return { text: `${f}search${g ? ":" + g : ""}\n${rx ? "regex: " + t.trim() : t}\n${f}` };
    }
    case "find_files": { const g = str("glob"); if (!g || !g.trim() || /[`\r\n]/.test(g.trim())) return { error: "find_files needs one glob, one line" }; return { text: "```find\n" + g.trim() + "\n```" }; }
    case "meaning": { const t = str("question"); if (!t || !t.trim()) return { error: "meaning needs a question" }; if (fenceUnsafe(t)) return { error: "meaning: the question contains a code fence, which this form cannot carry" }; const k = int("count"); const f = fenceFor(t); return { text: `${f}meaning${k !== null && k > 0 ? `:${k}` : ""}\n${t}\n${f}` }; }
    case "skill": { const n = str("name"); if (!n || !/^[A-Za-z0-9_.-]+$/.test(n)) return { error: "skill needs a plain name" }; return { text: `${f3}skill\n${n}\n${f3}` }; }
    case "move": case "copy": { const from = path("from"), to = path("to"); if (!from || !to) return { error: `${name} needs from and to` }; return { text: `${f3}${name}${a.replace === true ? " replace" : ""}\n${from}\n${to}\n${f3}` }; }
    case "tool": { const n = str("name"); if (!n || !/^[a-z][a-z0-9_-]{0,31}$/.test(n.trim())) return { error: "tool needs a plain lowercase name" }; const ar = str("args") ?? ""; if (fenceUnsafe(ar)) return { error: "tool: the arguments contain a code fence, which this form cannot carry" }; const f = fenceFor(ar); return { text: `${f}tool\n${n.trim()}\n${ar}\n${f}` }; }
    case "make_image": {
      // A size in brackets is the size, as on an image block's fence line.
      const p = path("path"), pr = str("prompt"), raw = str("size"), sz = raw === null ? null : raw.trim().replace(/^[[(<]\s*|\s*[\])>]$/g, "");
      if (!p || !pr || !pr.trim()) return { error: "make_image needs path and prompt" };
      if (sz !== null && sz.trim() && !/^\d{3,4}\s*[x×*]\s*\d{3,4}$/i.test(sz.trim())) return { error: "make_image: size is width x height, such as 1024x768" };
      if (fenceUnsafe(pr)) return { error: "make_image: the prompt contains a code fence, which this form cannot carry" };
      // v12.85: references and pictures to place become the block's `ref:` and `place:` lines; each path is one word, on
      // one line, as the block form takes it.
      const lines: string[] = [];
      // v12.85 (review): a path may hold spaces, as the block form takes it; it must name a picture, so the line the form
      // writes is read back as the line it is, never as words of the prompt.
      const picPath = (v: unknown): string | null => typeof v === "string" && v.trim() && !/[`\r\n]/.test(v) && picturePathLike(v) ? v.trim() : null;
      if (a.references !== undefined) {
        if (!Array.isArray(a.references)) return { error: "make_image: references is a list of paths" };
        for (const r of a.references) { const w = picPath(r); if (!w) return { error: "make_image: each reference is the path of a picture in the project, such as photos/product.png" }; lines.push(`ref: ${w}`); }
      }
      if (a.place !== undefined) {
        if (!Array.isArray(a.place)) return { error: "make_image: place is a list of {path, at, width}" };
        for (const it of a.place) {
          const o = it && typeof it === "object" ? it as Record<string, unknown> : {};
          const w = picPath(o.path);
          if (!w) return { error: "make_image: each place item has the path of a picture in the project, such as brand/logo.png" };
          const at = typeof o.at === "string" && /^[A-Za-z -]{1,24}$/.test(o.at.trim()) ? o.at.trim() : "";
          const width = typeof o.width === "number" && Number.isFinite(o.width) ? ` ${Math.round(o.width)}%` : "";
          lines.push(`place: ${w}${at ? " " + at : ""}${width}`);
        }
      }
      const f = fenceFor(pr);
      return { text: `${f}image:${p}${sz && sz.trim() ? " " + sz.trim().replace(/\s+/g, "") : ""}\n${lines.map((l) => l + "\n").join("")}${pr}\n${f}` };
    }
    case "make_video": {
      // v12.85: as make_image, with a length. The size and the length go on the fence line, as on a video block's.
      const p = path("path"), pr = str("prompt"), raw = str("size"), sz = raw === null ? null : raw.trim().replace(/^[[(<]\s*|\s*[\])>]$/g, "");
      const secs = typeof a.seconds === "number" && Number.isFinite(a.seconds) ? a.seconds : null;
      if (!p || !pr || !pr.trim()) return { error: "make_video needs path and prompt" };
      if (sz !== null && sz.trim() && !/^\d{3,4}\s*[x×*]\s*\d{3,4}$/i.test(sz.trim())) return { error: "make_video: size is width x height, such as 1280x720" };
      if (secs !== null && (secs <= 0 || secs > 600)) return { error: "make_video: seconds is the length, such as 5" };
      if (fenceUnsafe(pr)) return { error: "make_video: the prompt contains a code fence, which this form cannot carry" };
      // v12.85: the start and end frames become the block's `start:` and `end:` lines.
      const frame = (k: "start" | "end"): string | null | { error: string } => {
        const v = a[k];
        if (v === undefined || v === null || v === "") return null;
        return typeof v === "string" && v.trim() && !/[`\r\n]/.test(v) && picturePathLike(v) ? v.trim() : { error: `make_video: ${k} is the path of a picture in the project, such as frames/opening.png` };
      };
      const st = frame("start"), en = frame("end");
      if (st && typeof st === "object") return st;
      if (en && typeof en === "object") return en;
      const f = fenceFor(pr);
      return { text: `${f}video:${p}${sz && sz.trim() ? " " + sz.trim().replace(/\s+/g, "") : ""}${secs !== null ? ` ${Math.round(secs * 10) / 10}s` : ""}\n${st ? `start: ${st}\n` : ""}${en ? `end: ${en}\n` : ""}${pr}\n${f}` };
    }
    case "record_page": {
      // Next version: the size and the length on the fence line, as a record block's; the rest are its lines.
      const p = path("path"), pg = str("page");
      if (!p || !pg || !pg.trim()) return { error: "record_page needs path and page" };
      const raw = str("size"), sz = raw === null ? null : raw.trim().replace(/^[[(<]\s*|\s*[\])>]$/g, "");
      if (sz !== null && sz.trim() && !/^\d{3,4}\s*[x×*]\s*\d{3,4}$/i.test(sz.trim())) return { error: "record_page: size is width x height, such as 1280x720" };
      const secs = typeof a.seconds === "number" && Number.isFinite(a.seconds) ? a.seconds : null;
      if (secs !== null && (secs <= 0 || secs > 600)) return { error: "record_page: seconds is the length, such as 5" };
      const line = (k: string, v: unknown): string | { error: string } => {
        if (v === undefined || v === null || v === "") return "";
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        return t && !/[`\r\n]/.test(t) ? `${k}: ${t}\n` : { error: `record_page: ${k} is one line, such as ${k === "page" ? "charts/sales.html" : k === "sound" ? "clips/voice.wav" : k === "fps" ? "24" : "2s"}` };
      };
      const lines = [line("page", pg), line("sound", a.sound), line("fps", a.fps), line("at", a.at)];
      for (const l of lines) if (typeof l === "object") return l;
      return { text: `\`\`\`record:${p}${sz && sz.trim() ? " " + sz.trim().replace(/\s+/g, "") : ""}${secs !== null ? ` ${Math.round(secs * 10) / 10}s` : ""}\n${lines.join("")}\`\`\`` };
    }
    case "edit_pdf": {
      // The media plan's Wave 2: the very edit-pdf block, each list's entries one line each.
      const p = path("path");
      if (!p || !str("src")) return { error: "edit_pdf needs path and src" };
      const out: string[] = [];
      const one = (k: string, v: unknown): { error: string } | null => {
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        if (!t || /[`\r\n]/.test(t)) return { error: `edit_pdf: ${k} is one line each, such as ${k === "src" || k === "merge" ? "docs/report.pdf" : k === "pages" ? "1-3" : k === "rotate" ? "90 1-3" : k === "stamp" ? "DRAFT top-right" : k === "overlay" ? "img/logo.png bottom-right 20" : "2 10,20,30,5"}` };
        out.push(`${k}: ${t}\n`);
        return null;
      };
      const e0 = one("src", a.src);
      if (e0) return e0;
      for (const k of ["merge", "pages", "rotate", "stamp", "overlay", "redact"]) {
        const v = a[k];
        if (v === undefined || v === null || v === "") continue;
        if (k === "pages") { const e = one(k, v); if (e) return e; continue; }
        const list = Array.isArray(v) ? v : [v];
        if (list.length > 20) return { error: `edit_pdf: ${k} takes at most 20 entries` };
        for (const x of list) { const e = one(k, x); if (e) return e; }
      }
      return { text: `\`\`\`edit-pdf:${p}\n${out.join("")}\`\`\`` };
    }
    case "pdf_info":
    case "pdf_read":
    case "pdf_render":
    case "html_to_pdf": {
      // The media plan's Wave 2: the very block a model types, its lines one line each.
      const verb = name === "html_to_pdf" ? "print" : name.slice(4) as "info" | "read" | "render";
      const p = path("path");
      if (!p) return { error: `${name} needs path` };
      const line = (k: string, v: unknown): string | { error: string } => {
        if (v === undefined || v === null || v === "") return "";
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        return t && !/[`\r\n]/.test(t) ? `${k}: ${t}\n` : { error: `${name}: ${k} is one line, such as ${k === "src" ? (verb === "print" ? "site/report.html" : "docs/report.pdf") : k === "pages" || k === "grid" ? "1-5" : k === "dpi" ? "110" : "1"}` };
      };
      if ((verb === "render" || verb === "print") && !str("src")) return { error: `${name} needs path and src` };
      const lines = verb === "info" ? [] : verb === "read" ? [line("pages", a.pages)] : verb === "print" ? [line("src", a.src)] : [line("src", a.src), line("page", a.page), line("grid", a.grid), line("dpi", a.dpi)];
      for (const l of lines) if (typeof l === "object") return l;
      return { text: `\`\`\`${pdfVerbWord(verb)}:${p}\n${lines.join("")}\`\`\`` };
    }
    case "data_query":
    case "archive_info": {
      // The media plan's Wave 3 (3E): the very block a model types, each line one line with no backticks.
      const p = path("path");
      if (!p) return { error: `${name} needs path` };
      const raw = name === "data_query" ? (a.lines === undefined ? [] : a.lines) : (a.read === undefined || a.read === null || a.read === "" ? [] : [`read: ${String(a.read)}`]);
      if (!Array.isArray(raw) || raw.length > 12 || raw.some((x) => typeof x !== "string" || !x.trim() || x.length > 300 || /[\r\n`]/.test(x))) {
        return { error: `${name}: ${name === "data_query" ? "lines are at most 12 one-line texts" : "read is one entry's name on one line"} without backticks` };
      }
      return { text: `\`\`\`${name === "data_query" ? "data-query" : "archive-info"}:${p}\n${(raw as string[]).map((x) => x.trim() + "\n").join("")}\`\`\`` };
    }
    case "doc_read": {
      // The media plan's Wave 3 (3A): the very block a model types.
      const p = path("path");
      if (!p) return { error: "doc_read needs path" };
      if (a.from !== undefined && a.from !== null && !(typeof a.from === "number" && Number.isSafeInteger(a.from) && a.from >= 0)) return { error: "doc_read: from is a whole number of characters" };
      return { text: `\`\`\`doc-read:${p}\n${typeof a.from === "number" ? `from: ${a.from}\n` : ""}\`\`\`` };
    }
    case "image_info": {
      // The media plan's Wave 3 (3B): the very block a model types.
      const p = path("path");
      if (!p) return { error: "image_info needs path" };
      return { text: `\`\`\`image-info:${p}\n\`\`\`` };
    }
    case "render_svg": {
      // The media plan's Wave 3 (3D): the very block a model types.
      const p = path("path"), src = path("src");
      if (!p || !src) return { error: "render_svg needs path and src" };
      if (a.width !== undefined && a.width !== null && !(typeof a.width === "number" && Number.isInteger(a.width))) return { error: "render_svg: width is a whole number of pixels" };
      return { text: `\`\`\`render-svg:${p}\nsrc: ${src}\n${typeof a.width === "number" ? `width: ${a.width}\n` : ""}\`\`\`` };
    }
    case "edit_image": {
      // The media plan's Wave 3 (3B part 2): the very block a model types.
      const p = path("path"), src = path("src");
      if (!p || !src) return { error: "edit_image needs path and src" };
      const lines: string[] = [`src: ${src}`];
      const pushOne = (k: string, v: unknown): string | null => {
        if (v === undefined || v === null || v === "") return null;
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        if (!t || /[`\r\n]/.test(t)) return `edit_image: ${k} must be a single line without backticks`;
        lines.push(`${k}: ${t}`);
        return null;
      };
      const pushMany = (k: string, arr: unknown): string | null => {
        if (arr === undefined || arr === null) return null;
        if (!Array.isArray(arr)) return `edit_image: ${k} must be a list of strings`;
        for (const it of arr) { const err = pushOne(k, it); if (err) return err; }
        return null;
      };
      for (const err of [
        pushOne("crop", a.crop), pushOne("resize", a.resize), pushOne("width", a.width), pushOne("height", a.height),
        pushOne("rotate", a.rotate), pushOne("flip", a.flip), pushOne("quality", a.quality),
        pushMany("box", a.boxes), pushMany("arrow", a.arrows), pushMany("text", a.texts),
        pushMany("grid", a.grid), pushOne("diff", a.diff),
      ]) if (err) return { error: err };
      return { text: `\`\`\`edit-image:${p}\n${lines.map((l) => l + "\n").join("")}\`\`\`` };
    }
    case "audio_info": {
      const p = path("path");
      if (!p) return { error: "audio_info needs path" };
      const wf = path("waveform");
      if (a.waveform !== undefined && a.waveform !== null && a.waveform !== "" && !wf) return { error: "audio_info: waveform is a .png path" };
      return { text: `\`\`\`audio-info:${p}\n${wf ? `waveform: ${wf}\n` : ""}\`\`\`` };
    }
    case "edit_audio": {
      const p = path("path"), src = path("src");
      if (!p || !src) return { error: "edit_audio needs path and src" };
      const lines: string[] = [`src: ${src}`];
      const pushOne = (k: string, v: unknown): string | null => {
        if (v === undefined || v === null || v === "") return null;
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        if (!t || /[`\r\n]/.test(t)) return `edit_audio: ${k} must be a single line without backticks`;
        lines.push(`${k}: ${t}`);
        return null;
      };
      const pushMany = (k: string, arr: unknown): string | null => {
        if (arr === undefined || arr === null) return null;
        if (!Array.isArray(arr)) return `edit_audio: ${k} must be a list of strings`;
        for (const it of arr) { const err = pushOne(k, it); if (err) return err; }
        return null;
      };
      for (const err of [
        pushOne("trim", a.trim), pushMany("cut", a.cuts), pushMany("concat", a.concats),
        pushOne("crossfade", a.crossfade), pushOne("normalize", a.normalize), pushOne("gain", a.gain),
        pushOne("hpf", a.hpf), pushOne("eq", a.eq), pushOne("fade", a.fade),
        pushMany("mix", a.mixes), pushOne("rate", a.rate), pushOne("channels", a.channels),
      ]) if (err) return { error: err };
      return { text: `\`\`\`edit-audio:${p}\n${lines.map((l) => l + "\n").join("")}\`\`\`` };
    }
    case "video_info": {
      const p = path("path");
      if (!p) return { error: "video_info needs path" };
      const lines: string[] = [];
      const grid = path("grid");
      if (a.grid !== undefined && a.grid !== null && a.grid !== "" && !grid) return { error: "video_info: grid is a .png path" };
      if (grid) lines.push(`grid: ${grid}`);
      const fo = path("frame_out"), fa = str("frame_at");
      if (fo) {
        const t = fa && fa.trim() && !/[`\r\n]/.test(fa) ? fa.trim() : "0s";
        lines.push(`frame: ${t} ${fo}`);
      }
      return { text: `\`\`\`video-info:${p}\n${lines.map((l) => l + "\n").join("")}\`\`\`` };
    }
    case "edit_video": {
      const p = path("path"), src = path("src");
      if (!p || !src) return { error: "edit_video needs path and src" };
      const raw = str("size"), sz = raw === null ? null : raw.trim().replace(/^[[(<]\s*|\s*[\])>]$/g, "");
      if (sz !== null && sz.trim() && !/^\d{3,4}\s*[x×*]\s*\d{3,4}$/i.test(sz.trim())) return { error: "edit_video: size is width x height, such as 1280x720" };
      const lines: string[] = [`src: ${src}`];
      const pushOne = (k: string, v: unknown): string | null => {
        if (v === undefined || v === null || v === "") return null;
        const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : null;
        if (!t || /[`\r\n]/.test(t)) return `edit_video: ${k} must be a single line without backticks`;
        lines.push(`${k}: ${t}`);
        return null;
      };
      const pushMany = (k: string, arr: unknown): string | null => {
        if (arr === undefined || arr === null) return null;
        if (!Array.isArray(arr)) return `edit_video: ${k} must be a list of strings`;
        for (const it of arr) { const err = pushOne(k, it); if (err) return err; }
        return null;
      };
      for (const err of [
        pushOne("trim", a.trim), pushMany("cut", a.cuts), pushMany("replace", a.replaces), pushMany("concat", a.concats),
        pushOne("transition", a.transition), pushOne("speed", a.speed), pushOne("fit", a.fit), pushOne("crop", a.crop),
        pushOne("captions", a.captions), pushMany("caption", a.cues), pushOne("caption-style", a.caption_style),
        pushMany("overlay", a.overlays), pushOne("audio", a.audio), pushOne("sound", a.sound), pushOne("fade", a.fade), pushOne("fps", a.fps),
      ]) if (err) return { error: err };
      return { text: `\`\`\`edit-video:${p}${sz && sz.trim() ? " " + sz.trim().replace(/\s+/g, "") : ""}\n${lines.map((l) => l + "\n").join("")}\`\`\`` };
    }
    case "task_complete": return { text: "[TASK_COMPLETE]" };
    default: return { error: `${name}: not a PROMPIT tool` };
  }
}

/** Every call of a reply, in order, as text appended to the reply, plus the
 *  ones that could not be mapped (reported to the model as observations). */
export function toolCallsToText(calls: { name: string; args: string }[]): { text: string; unmapped: string[] } {
  const parts: string[] = [];
  const unmapped: string[] = [];
  for (const c of calls) {
    const r = toolCallToFence(c.name, c.args);
    if ("text" in r) parts.push(r.text); else unmapped.push(r.error);
  }
  return { text: parts.join("\n"), unmapped };
}

/** One JSON string from `s[i]` (its opening quote), decoded as far as it has arrived (v12.101). `closed` says the
 *  closing quote came. An escape that has not fully arrived (a lone `\`, a `\u` with fewer than four digits) ends the
 *  value before it; an escape JSON does not have makes it null. */
function readJsonStringSoFar(s: string, i: number): { value: string; end: number; closed: boolean } | null {
  const ESC: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  let out = "";
  let j = i + 1;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '"') return { value: out, end: j + 1, closed: true };
    if (ch !== "\\") { out += ch; j++; continue; }
    if (j + 1 >= s.length) break;
    const e = s[j + 1];
    if (e in ESC) { out += ESC[e]; j += 2; continue; }
    if (e !== "u") return null;
    const hex = s.slice(j + 2, j + 6);
    if (hex.length < 4) break;
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    out += String.fromCharCode(parseInt(hex, 16));
    j += 6;
  }
  return { value: out, end: s.length, closed: false };
}

/** What a write_file call's arguments hold SO FAR (v12.101): its path, once that string has fully arrived, and its
 *  content as far as it has. Read as the top-level object it is, key by key, never by searching: a "path" inside the
 *  file's own content is inside a string and never read as a key. Null when the arguments are not that shape (a
 *  value that is not a string, an unknown escape), or when the content began before the path arrived, so the file it
 *  belongs to is unknown. `complete` says the content string closed: the file arrived whole and only the end of the
 *  object was cut. PURE. */
export function partialWriteArgs(args: string): { path: string; content: string; complete: boolean } | null {
  let i = 0;
  const ws = () => { while (i < args.length && /\s/.test(args[i])) i++; };
  ws();
  if (args[i] !== "{") return null;
  i++;
  let path: string | null = null;
  let content: { value: string; closed: boolean } | null = null;
  while (i < args.length) {
    ws();
    if (args[i] === "}") break;
    if (args[i] !== '"') return null;
    const key = readJsonStringSoFar(args, i);
    if (!key || !key.closed) break;
    i = key.end;
    ws();
    if (i >= args.length) break;
    if (args[i] !== ":") return null;
    i++;
    ws();
    if (i >= args.length) break;
    if (args[i] !== '"') return null;
    const v = readJsonStringSoFar(args, i);
    if (!v) return null;
    if (key.value === "path") { if (v.closed) path = v.value; else break; }
    else if (key.value === "content") {
      if (path === null) return null;
      content = { value: v.value, closed: v.closed };
      if (!v.closed) break;
    }
    i = v.end;
    ws();
    if (args[i] === ",") { i++; continue; }
    break;
  }
  if (path === null || content === null) return null;
  const p = path.trim();
  if (!p || /[\r\n`]/.test(p)) return null;
  return { path: p, content: content.value, complete: content.closed };
}

/** The native calls a reply was carrying when it was cut (v12.101), as the text they stand for. Before, a reply cut
 *  while it carried calls lost all of them, complete ones included, and a write_file cut part-way lost its file: a
 *  fence the model typed keeps its complete lines and is asked for the rest. Now the calls get what fences get:
 *  - one whose arguments arrived whole is mapped as any (toolCallsToText: run, or reported as not mapped);
 *  - a write_file whose content string closed is that whole call;
 *  - the LAST call, a write_file part-way through its content, becomes the OPEN fence it stands for, `file:` and its
 *    path then the content so far with no closer, put last, so the cut-file path holds its complete lines and asks
 *    for the rest exactly as for a fence (nothing half is ever written);
 *  - any other call still arriving is reported as not mapped, as before.
 *  `open` names the file so held. PURE. */
export function cutCallsToText(calls: { name: string; args: string }[]): { text: string; unmapped: string[]; open: string | null } {
  const last = calls.length ? calls[calls.length - 1] : null;
  let wholeCalls = calls;
  let openText = "", open: string | null = null;
  if (last && last.name === "write_file") {
    let parsed = true;
    try { JSON.parse(last.args); } catch { parsed = false; }
    const w = parsed ? null : partialWriteArgs(last.args);
    if (w) {
      wholeCalls = calls.slice(0, -1);
      if (w.complete) wholeCalls = [...wholeCalls, { name: last.name, args: JSON.stringify({ path: w.path, content: w.content }) }];
      else { openText = `${fenceFor(w.content)}file:${w.path}\n${w.content}`; open = w.path; }
    }
  }
  const mapped = toolCallsToText(wholeCalls);
  const text = [mapped.text, openText].filter(Boolean).join("\n");
  return { text, unmapped: mapped.unmapped, open };
}

export const HUNK_OPEN = "<<<<", HUNK_MID = "====", HUNK_CLOSE = ">>>>";

/** The body of a text patch: `<<<<` / old lines / `====` / new lines / `>>>>`,
 *  each marker alone on its line. Null when the body is not that shape, so
 *  a rangeless header with prose in it stays a refusal, as before.
 *
 *  The markers a model ACTUALLY writes are accepted (v11.73). PROMPIT asks for
 *  four characters; models are trained on git's seven (`<<<<<<<`) and on
 *  Aider's `<<<<<<< SEARCH` / `>>>>>>> REPLACE`, and every one of those was
 *  refused — measured, along with a leading blank line and prose after the
 *  closer. Six of one run's nine patch refusals were exactly this. So: four or
 *  more of the character, an optional label after it, blank lines around the
 *  block, and anything past the closer ignored as the commentary it is.
 *
 *  What does NOT change is the safety. The find text must still occur exactly
 *  once at line boundaries, so a body this misreads refuses rather than
 *  writing the wrong thing. */
// 3+ chars with optional label (<<< SEARCH, ===, >>> REPLACE), plus bare 2-char << / >> (no trailing words)
// so short hunk markers models actually emit work without matching code expressions like `a << b`.
const HUNK_OPEN_RE = /^(?:<{3,}(?:\s+\S.*)?|<<)$/;
const HUNK_MID_RE = /^={3,}(?:\s+\S.*)?$/;
const HUNK_CLOSE_RE = /^(?:>{3,}(?:\s+\S.*)?|>>)$/;

export function parseHunk(body: string): { find: string; replace: string } | null {
  const all = body.replace(/\r\n/g, "\n").split("\n");
  let a = 0, b = all.length - 1;
  while (a < all.length && !all[a].trim()) a++;
  while (b > a && !all[b].trim()) b--;
  const lines = all.slice(a, b + 1);
  if (!lines.length || !HUNK_OPEN_RE.test(lines[0].trim())) return null;
  const mid = lines.findIndex((l, i) => i > 0 && HUNK_MID_RE.test(l.trim()));
  if (mid === -1) return null;
  const close = lines.findIndex((l, i) => i > mid && HUNK_CLOSE_RE.test(l.trim()));
  if (close === -1) return null;
  const find = lines.slice(1, mid).join("\n");
  const replace = lines.slice(mid + 1, close).join("\n");
  if (!find.trim()) return null;            // nothing to anchor on
  return { find, replace };
}

/**
 * Every way a hunk body could be split (v11.76). `parseHunk` takes the FIRST
 * divider and the first closer, which is right until the quoted text itself
 * holds a line that looks like one: a markdown title underlined with `====`
 * inside the OLD half made the title alone the find text and the underline
 * part of the replacement, and `applyTextPatch` then matched that one line
 * and wrote the garbage in (measured). Every divider and closer after it is a
 * candidate; the caller picks by what the file says. Bounded at 64.
 */
export function hunkSplits(body: string): { find: string; replace: string }[] {
  const all = body.replace(/\r\n/g, "\n").split("\n");
  let a = 0, b = all.length - 1;
  while (a < all.length && !all[a].trim()) a++;
  while (b > a && !all[b].trim()) b--;
  const lines = all.slice(a, b + 1);
  if (!lines.length || !HUNK_OPEN_RE.test(lines[0].trim())) return [];
  // v12.75 (review g4 L13): which lines are dividers and which are closers is asked of each line ONCE. Every line after every
  // divider used to be asked again, so a hunk of 20,000 divider lines and no closer was 20,000 times 20,000 questions (6 s), and
  // each divider also cut its find text out of the lines before it. A divider with no closer after it is no split, nor is any
  // later one, so the walk ends there. The splits and their order are the same: each divider in turn, each closer after it.
  const mids: number[] = [], closes: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (HUNK_MID_RE.test(t)) mids.push(i);
    else if (HUNK_CLOSE_RE.test(t)) closes.push(i);
  }
  const out: { find: string; replace: string }[] = [];
  let first = 0;                       // the first closer after the divider in hand
  for (const mid of mids) {
    if (out.length >= 64) break;
    while (first < closes.length && closes[first] < mid) first++;
    if (first >= closes.length) break;
    const find = lines.slice(1, mid).join("\n");
    if (!find.trim()) continue;
    for (let k = first; k < closes.length && out.length < 64; k++) out.push({ find, replace: lines.slice(mid + 1, closes[k]).join("\n") });
  }
  return out;
}

/** Apply a quoted hunk against the file it names: the split whose old text
 *  occurs EXACTLY ONCE wins, the longest such old text when more than one
 *  does (a longer literal match is more evidence of what was meant, and the
 *  shorter is always inside it), the first split on a tie. No split matching
 *  once reports the first split's count, so the refusal reads as before.
 *  Exactly-once at line boundaries is the first case that writes; since v12.57
 *  the only other is exactly-once with the indentation corrected
 *  (applyIndentShifted), tried only when no split matches as written.
 *
 *  A split whose NEW text holds more marker-shaped lines than its old text is
 *  never taken (v11.79): that is a divider or a second hunk leaking into the
 *  file, which is how test 4.1 wrote `=======` into mobs.js. A title
 *  underline kept or changed is balanced by the one in the old text. When the
 *  ONLY split that would apply is a leaking one, `leaked` says so and nothing
 *  is written. */
const markerLines = (s: string) => s.split("\n").filter((l) => {
  const t = l.trim();
  return HUNK_OPEN_RE.test(t) || HUNK_MID_RE.test(t) || HUNK_CLOSE_RE.test(t);
}).length;

/** The most hunks one patch block applies (the media plan's Wave 3, T1). */
export const PATCH_MAX_HUNKS = 16;

/**
 * The hunks of one patch body (the media plan's Wave 3, T1): a closer line (`>>>>`) followed, past blank lines only, by an
 * opener line (`<<<<`) ends one hunk and starts the next. Each piece is a hunk body as applyOneHunk reads it; the last keeps
 * whatever follows its closer, as a lone hunk always has. A body with no such boundary is ONE piece, the body itself, so a
 * lone hunk is read exactly as before. Bounded: past PATCH_MAX_HUNKS + 1 pieces it stops counting (the caller refuses).
 */
export function hunkBodies(body: string): string[] {
  const all = body.replace(/\r\n/g, "\n").split("\n");
  let a = 0;
  while (a < all.length && !all[a].trim()) a++;
  if (a >= all.length || !HUNK_OPEN_RE.test(all[a].trim())) return [body];
  const out: string[] = [];
  let start = a;
  for (let i = a + 1; i < all.length && out.length <= PATCH_MAX_HUNKS; i++) {
    if (!HUNK_CLOSE_RE.test(all[i].trim())) continue;
    let j = i + 1;
    while (j < all.length && !all[j].trim()) j++;
    if (j < all.length && HUNK_OPEN_RE.test(all[j].trim())) { out.push(all.slice(start, i + 1).join("\n")); start = j; i = j; }
  }
  if (!out.length) return [body];
  out.push(all.slice(start).join("\n"));
  return out;
}

/** What applyHunkPatch answers. With several hunks (T1): `hunks` their number when all applied, and `span` the lines of the
 *  result that changed (1-based, inclusive; `to` below `from` when lines were only removed); `hunkOf` the hunk that did not
 *  apply, when one did not (then `next` is the file unchanged: none of them is written); `tooMany` past PATCH_MAX_HUNKS (none run);
 *  `ranged` when several were sent under a line range, which picks among repeats of ONE quoted text. */
export type HunkPatchResult = {
  next: string; count: number; at: number; find: string; replace: string; leaked?: true; inRange?: number; reindented?: { file: string; quote: string };
  hunks?: number; span?: { from: number; to: number }; hunkOf?: { n: number; of: number }; tooMany?: true; ranged?: true;
};

/** Apply a patch body of one or more quoted hunks (T1): each in turn against the text the ones before it left, all or none.
 *  A lone hunk is applyOneHunk's answer exactly. */
export function applyHunkPatch(body: string, hunk: string, within?: { from: number; to: number }, allowUnevenIndent = false): HunkPatchResult {
  const parts = hunkBodies(hunk);
  if (parts.length === 1) return applyOneHunk(body, hunk, within, allowUnevenIndent);
  const none = { next: body, count: 0, at: 0, find: "", replace: "" };
  if (parts.length > PATCH_MAX_HUNKS) return { ...none, tooMany: true };
  if (within) return { ...none, ranged: true };
  let cur = body, reindented: { file: string; quote: string } | undefined;
  const finds: string[] = [], replaces: string[] = [];
  for (const [k, part] of parts.entries()) {
    const r = applyOneHunk(cur, part, undefined, allowUnevenIndent);
    if (r.leaked || r.at <= 0) return { ...r, next: body, hunkOf: { n: k + 1, of: parts.length } };
    cur = r.next; finds.push(r.find); replaces.push(r.replace);
    reindented ??= r.reindented;
  }
  const a = body.replace(/\n$/, "").split("\n"), b = cur.replace(/\n$/, "").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const span = { from: head + 1, to: b.length - tail };
  return { next: cur, count: 1, at: span.from, find: finds.join("\n"), replace: replaces.filter((x) => x !== "").join("\n"), hunks: parts.length, span, ...(reindented ? { reindented } : {}) };
}

function applyOneHunk(
  body: string, hunk: string, within?: { from: number; to: number }, allowUnevenIndent = false,
): HunkPatchResult {
  const splits = hunkSplits(hunk);
  if (!splits.length) return { next: body, count: 0, at: 0, find: "", replace: "" };
  const leaks = (sp: { find: string; replace: string }) => markerLines(sp.replace) > markerLines(sp.find);
  // With a range (v12.5) a split "applies" by applyTextPatchWithin's rule;
  // without one, exactly as before: exactly once in the file.
  const tryOne = (sp: { find: string; replace: string }) => {
    if (!within) { const r = applyTextPatch(body, sp.find, sp.replace); return { ...r, ok: r.count === 1 }; }
    const r = applyTextPatchWithin(body, sp.find, sp.replace, within);
    return { next: r.next, count: r.count, at: r.at, inRange: r.inRange, ok: r.applied };
  };
  let best: { next: string; count: number; at: number; find: string; replace: string; inRange?: number } | null = null;
  for (const sp of splits) {
    if (leaks(sp)) continue;
    const { ok, ...r } = tryOne(sp);
    if (ok && (!best || sp.find.length > best.find.length)) best = { ...r, find: sp.find, replace: sp.replace };
  }
  if (best) return best;
  if (splits.some((sp) => leaks(sp) && tryOne(sp).ok)) {
    return { next: body, count: 0, at: 0, find: splits[0].find, replace: splits[0].replace, leaked: true };
  }
  // v12.57: no split matches as written. The same pass again, through applyIndentShifted (exactly
  // once with the indentation corrected), under the SAME leak rule: a leaking split is never applied
  // this way either, and when it is the only one that would be, `leaked` says so.
  let shifted: { next: string; at: number; find: string; replace: string; file: string; quote: string } | null = null;
  for (const sp of splits) {
    if (leaks(sp)) continue;
    const s = applyIndentShifted(body, sp.find, sp.replace);
    if (s && (!shifted || sp.find.length > shifted.find.length)) shifted = { ...s, find: sp.find, replace: sp.replace };
  }
  if (shifted) {
    return { next: shifted.next, count: 0, at: shifted.at, find: shifted.find, replace: shifted.replace, reindented: { file: shifted.file, quote: shifted.quote } };
  }
  if (splits.some((sp) => leaks(sp) && applyIndentShifted(body, sp.find, sp.replace))) {
    return { next: body, count: 0, at: 0, find: splits[0].find, replace: splits[0].replace, leaked: true };
  }
  // Opt-in fallback for non-indentation-sensitive files (.js/.ts/.html/.css/etc.): when trimmed lines
  // match uniquely once (and meet the substance floor), apply with anchor re-indentation under the
  // exact same leak rule. Indent-sensitive files (Python, YAML, Makefile, ...) never pass true here.
  if (allowUnevenIndent) {
    let trimmed: { next: string; at: number; find: string; replace: string; file: string; quote: string } | null = null;
    for (const sp of splits) {
      if (leaks(sp)) continue;
      const t = applyTrimmedUnique(body, sp.find, sp.replace, within);
      if (t && (!trimmed || sp.find.length > trimmed.find.length)) trimmed = { ...t, find: sp.find, replace: sp.replace };
    }
    if (trimmed) {
      return { next: trimmed.next, count: 0, at: trimmed.at, find: trimmed.find, replace: trimmed.replace, reindented: { file: trimmed.file, quote: trimmed.quote } };
    }
    if (splits.some((sp) => leaks(sp) && applyTrimmedUnique(body, sp.find, sp.replace, within))) {
      return { next: body, count: 0, at: 0, find: splits[0].find, replace: splits[0].replace, leaked: true };
    }
  }
  const { ok: _ok, ...first } = tryOne(splits[0]);
  return { ...first, find: splits[0].find, replace: splits[0].replace };
}

/** Apply a text patch. `count` is how many times the old text occurs at line
 *  boundaries; the patch is applied ONLY when it is exactly one, and the
 *  caller says which of the other two cases it was. `at` is the 1-based line
 *  the replacement starts on, for the echo. */
export function applyTextPatch(body: string, find: string, replace: string): { next: string; count: number; at: number } {
  const { text, hits } = textHits(body, find);
  const count = hits.length;
  if (count !== 1) return { next: body, count, at: 0 };
  return { next: spliceTextAt(body, text, hits[0], find, replace), count, at: text.slice(0, hits[0]).split("\n").length };
}

/** Where `find` occurs at line boundaries in `body` (character offsets into
 *  the normalised text), and that text. Shared by both text patches. */
function textHits(body: string, find: string): { text: string; hits: number[] } {
  const text = body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const hits: number[] = [];
  let from = 0;
  while (true) {
    const i = text.indexOf(find, from);
    if (i === -1) break;
    const startOk = i === 0 || text[i - 1] === "\n";
    const end = i + find.length;
    const endOk = end === text.length || text[end] === "\n";
    if (startOk && endOk) hits.push(i);
    from = i + 1;
  }
  return { text, hits };
}

/** The file with `find` at offset `idx` replaced by `replace`. */
function spliceTextAt(body: string, text: string, idx: number, find: string, replace: string): string {
  const trailing = body.endsWith("\n");
  const head = text.slice(0, idx), tail = text.slice(idx + find.length);
  // An empty replacement deletes the lines AND the newline that separated
  // them from what follows, so no blank line is left behind. At the very top
  // of the file too (v11.76): deleting the first lines used to leave a blank
  // first line, because the separator was kept when nothing came before it.
  // v12.75 (review g4 L10): deleting the LAST lines left a blank one, whatever the comment says: nothing follows them, so
  // there was no newline after them to take, and the one before them was kept (a/b/c, delete c, gave "a\nb\n" and then the
  // file's own final newline on top of it). Where nothing follows, the newline BEFORE the deleted lines goes instead.
  const joined = replace === ""
    ? (tail === "" && head.endsWith("\n") ? head.slice(0, -1) : head + (tail.startsWith("\n") ? tail.slice(1) : tail))
    : head + replace + tail;
  return joined + (trailing ? "\n" : "");
}

/** A text patch under a RANGE (v12.5): the quoted text, found at line
 *  boundaries as always, is applied where exactly ONE occurrence overlaps
 *  lines `within.from`..`within.to`, or else where the whole file holds it
 *  exactly once (the range was stale, the quote is not). Two or more inside
 *  the range, or several in the file and none inside it, writes nothing:
 *  `count` is the whole file's, `inRange` the range's. */
export function applyTextPatchWithin(body: string, find: string, replace: string, within: { from: number; to: number }): { next: string; count: number; at: number; inRange: number; applied: boolean } {
  const { text, hits } = textHits(body, find);
  const span = find.split("\n").length;
  const lined = hits.map((i) => ({ i, start: text.slice(0, i).split("\n").length }));
  const inside = lined.filter((h) => h.start + span - 1 >= within.from && h.start <= within.to);
  const pick = inside.length === 1 ? inside[0] : lined.length === 1 ? lined[0] : null;
  if (!pick) return { next: body, count: hits.length, at: 0, inRange: inside.length, applied: false };
  return { next: spliceTextAt(body, text, pick.i, find, replace), count: hits.length, at: pick.start, inRange: inside.length, applied: true };
}

/**
 * Where in the file the model most likely MEANT, when its quoted text matched
 * nothing.
 *
 * A zero-match refusal used to say only that the text does not occur, which
 * leaves the model to quote again out of the same memory that was already
 * wrong. Measured on test 1.6 (21 September): 25 of 97 patches were refused
 * this way, one whole step each.
 *
 * Scored per line. A line equal after whitespace normalisation counts 1; a
 * line sharing more than half its identifiers counts that share, so a quote
 * with the wrong indentation, a typo, or one stale line still finds its
 * region. A best window below a third of the quoted lines returns null:
 * pointing at a region that is not the one meant is worse than saying nothing.
 *
 * Pure, and it reads nothing — the body is what the caller already holds.
 */
export function nearestTextMatch(body: string, find: string): { from: number; to: number } | null {
  const norm = (l: string) => l.replace(/\s+/g, " ").trim();
  const words = (l: string) => l.split(/[^A-Za-z0-9_$]+/).filter(Boolean);
  const all = body.length ? body.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const need = find.replace(/\r\n/g, "\n").split("\n").map(norm).filter(Boolean);
  if (!all.length || !need.length) return null;
  // A quote is small and a source file is not a database. Past this the scan
  // is skipped rather than made to crawl in front of the model.
  if (all.length * need.length > 400_000) return null;
  const fn = all.map(norm);
  const fw = fn.map(words);
  const nw = need.map(words);
  const nset = nw.map((w) => new Set(w));
  const nlen = nw.map((w) => w.length);
  const sim = (i: number, j: number): number => {
    if (fn[i] === need[j]) return 1;
    const a = fw[i];
    if (!a.length || !nlen[j]) return 0;
    let hit = 0;
    for (const w of a) if (nset[j].has(w)) hit++;
    const share = hit / Math.max(a.length, nlen[j]);
    return share > 0.5 ? share : 0;
  };
  let best = 0, at = -1;
  for (let i = 0; i < all.length; i++) {
    let s = 0;
    for (let j = 0; j < need.length && i + j < all.length; j++) s += sim(i + j, j);
    if (s > best) { best = s; at = i; }
  }
  // A third of the quoted lines, and never less than 0.6 of one. The floor is
  // what makes the COMMON case work: a one-line quote can only ever reach 1.0
  // by matching exactly, and an exact match would not have been refused — so a
  // flat threshold of one whole line silently answered "nothing close" to
  // every single-line miss, which is most of them. 0.6 still means the file
  // line shares most of its identifiers with what was quoted, because `sim`
  // has already discarded anything under half.
  if (at === -1 || best < Math.max(0.6, need.length / 3)) return null;
  return { from: at + 1, to: Math.min(all.length, at + need.length) };
}

/** v12.38, MEASURED and never applied: in how many places the quoted lines match `body` as one block when
 *  each line is compared with its trailing whitespace dropped (`trailing`), and with its indentation
 *  dropped as well (`indent`). Written beside a "text found 0 time(s)" refusal so the operator's real runs
 *  can say whether a whitespace-tolerant patch would have helped, before one is built (their "measure
 *  first", 5 October 2026). Pure; nothing here writes, and the refusal itself is unchanged. */
export function looseMatchCounts(body: string, find: string): { trailing: number; indent: number } {
  const lines = body.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const want = find.replace(/\r\n/g, "\n").split("\n");
  // The same ceiling as nearestTextMatch: a quote is small and a source file is not a database.
  if (!find.trim() || lines.length * want.length > 400_000) return { trailing: 0, indent: 0 };
  const count = (f: (s: string) => string) => {
    const a = lines.map(f), b = want.map(f);
    let n = 0;
    for (let i = 0; i + b.length <= a.length; i++) {
      let ok = true;
      for (let j = 0; j < b.length && ok; j++) ok = a[i + j] === b[j];
      if (ok) n++;
    }
    return n;
  };
  return { trailing: count((s) => s.trimEnd()), indent: count((s) => s.trim()) };
}

/** The line comparisons looseMatchCounts, applyIndentShifted and nearestTextMatch stop at. */
const MEASURE_CEILING = 400_000;

/** How many times `want` occurs in `lines` as one block of whole lines. */
function blockCount(lines: string[], want: string[]): number {
  let n = 0;
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length && ok; j++) ok = lines[i + j] === want[j];
    if (ok) n++;
  }
  return n;
}

/** Curly quotes, non-breaking spaces and en/em dashes read as their plain forms. */
const plainForms = (s: string): string =>
  s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u00A0\u202F]/g, " ").replace(/[\u2013\u2014]/g, "-");

export type QuoteMissKind = "lookalike" | "blank-lines" | "uneven-indent" | "after-earlier-patch" | "outline-only" | "words" | "unmeasured";

/**
 * Next version, MEASURED and never applied: why a quoted hunk's old text was found nowhere in the file, as one word for the
 * `patch-refused` record (the operator's "measure first", 29 November 2026). The first that fits:
 *  - `lookalike`: exactly once with curly quotes, non-breaking spaces and en/em dashes read as their plain forms;
 *  - `blank-lines`: exactly once with every line trimmed and blank lines left out of both, but not with blank lines kept;
 *  - `uneven-indent`: exactly once with every line trimmed, so v12.57 refused it for its indentation;
 *  - `after-earlier-patch`: exactly once in `before`, the file as this reply's first patch of it found it;
 *  - `outline-only`: the file was outlined and never read or written in this run;
 *  - `words`: anything else.
 * Over the same ceiling as looseMatchCounts, `unmeasured`. Pure: nothing here reads, writes or decides a refusal; the
 * refusal and what the model is told are unchanged, and only the word reaches the record, never the text.
 */
export function quoteMissKind(body: string, find: string, o: { before?: string; outlineOnly?: boolean } = {}): QuoteMissKind {
  const split = (t: string) => t.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const lines = split(body), want = find.replace(/\r\n/g, "\n").split("\n");
  const prior = o.before === undefined ? null : split(o.before);
  if (lines.length * want.length > MEASURE_CEILING || (prior && prior.length * want.length > MEASURE_CEILING)) return "unmeasured";
  if (blockCount(lines.map(plainForms), want.map(plainForms)) === 1) return "lookalike";
  const trim = (a: string[]) => a.map((s) => s.trim());
  const trimmedOnce = blockCount(trim(lines), trim(want)) === 1;
  const solid = (a: string[]) => trim(a).filter(Boolean);
  if (!trimmedOnce && solid(want).length && blockCount(solid(lines), solid(want)) === 1) return "blank-lines";
  if (trimmedOnce) return "uneven-indent";
  if (prior && blockCount(prior, want) === 1) return "after-earlier-patch";
  if (o.outlineOnly) return "outline-only";
  return "words";
}

export type BadPatchKind = "bad-path" | "empty-quote" | "unified-diff" | "text-before-hunk" | "incomplete-markers" | "no-markers";

/**
 * Next version, MEASURED and never applied: why a rangeless ```patch block was not a quoted hunk, as one word for the
 * `patch-refused` record. `isHunk` is the parser's own verdict on the body (parseHunk). The first that fits:
 *  - `bad-path`: the body is a quoted hunk, so it was the header's path that was refused (empty, or ending in a space or colon);
 *  - `empty-quote`: a full <<<< / ==== / >>>> shape whose old half is blank;
 *  - `unified-diff`: @@ lines with - or + lines;
 *  - `text-before-hunk`: a full quoted hunk after one or more other lines;
 *  - `incomplete-markers`: <<<< present, ==== or >>>> after it missing;
 *  - `no-markers`: anything else.
 * One pass over the block's own lines. Pure; the refusal and what the model is told are unchanged.
 */
export function badPatchKind(body: string, isHunk: boolean): BadPatchKind {
  if (isHunk) return "bad-path";
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const open = lines.findIndex((l) => HUNK_OPEN_RE.test(l.trim()));
  const mid = open === -1 ? -1 : lines.findIndex((l, i) => i > open && HUNK_MID_RE.test(l.trim()));
  const close = mid === -1 ? -1 : lines.findIndex((l, i) => i > mid && HUNK_CLOSE_RE.test(l.trim()));
  if (close !== -1 && !lines.slice(open + 1, mid).some((l) => l.trim())) return "empty-quote";
  if (lines.some((l) => l.startsWith("@@")) && lines.some((l) => /^[-+]/.test(l) && !/^(?:---|\+\+\+)(?:\s|$)/.test(l))) return "unified-diff";
  if (close !== -1 && lines.slice(0, open).some((l) => l.trim()) && parseHunk(lines.slice(open).join("\n"))) return "text-before-hunk";
  if (open !== -1 && close === -1) return "incomplete-markers";
  return "no-markers";
}

/** The spaces and tabs a line starts with. */
const leadOf = (s: string): string => /^[ \t]*/.exec(s)![0];

/** An indentation as words, for the model and the record: "4 spaces", "1 tab", "no indentation". */
export function describeIndent(s: string): string {
  if (!s) return "no indentation";
  const tabs = s.split("\t").length - 1, spaces = s.split(" ").length - 1;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return [tabs ? part(tabs, "tab") : "", spaces ? part(spaces, "space") : ""].filter(Boolean).join(" and ");
}

/**
 * v12.57: a quote that matches only with its indentation corrected (the operator's go, 14 October 2026).
 *
 * MEASURED first, by v12.38's looseMatchCounts on real runs: on the Windows VM 148 of 259 refused edits
 * were a quote that occurs nowhere as written and EXACTLY ONCE when each line is compared with the spaces
 * at both ends dropped. Each one cost the model a whole step to quote again. This applies such a quote
 * under three rules, compared the same way it was measured, and returns null for anything else, so the
 * caller refuses exactly as before:
 *  1. with both ends of every line trimmed, the quote occurs exactly ONCE in the file;
 *  2. the indentation differs by the SAME amount on every non-blank line: the file's is A + r where the
 *     quote's is B + r, with B the quote's least-indented line's own and A the file's on that line;
 *  3. every non-blank line of the NEW text starts with B, so it can be moved by the same amount.
 * The new lines are written with B replaced by A, so their indentation relative to each other is kept
 * (which is what makes this safe where indentation is meaning, as in Python). `file` and `quote` are A
 * and B, for the model and the record. Pure: nothing here reads or writes; the caller writes through
 * the same guarded path as every patch.
 */
export function applyIndentShifted(body: string, find: string, replace: string): { next: string; at: number; file: string; quote: string } | null {
  const text = body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lines = text.split("\n");
  const want = find.replace(/\r\n/g, "\n").split("\n");
  // The same ceiling as looseMatchCounts and nearestTextMatch.
  if (!find.trim() || lines.length * want.length > 400_000) return null;
  const a = lines.map((s) => s.trim()), b = want.map((s) => s.trim());
  let hit = -1;
  for (let i = 0; i + b.length <= a.length; i++) {
    let ok = true;
    for (let j = 0; j < b.length && ok; j++) ok = a[i + j] === b[j];
    if (!ok) continue;
    if (hit !== -1) return null;   // twice: ambiguous, refused as before
    hit = i;
  }
  if (hit === -1) return null;
  const solid = b.map((t, j) => t ? j : -1).filter((j) => j !== -1);
  let base = solid[0];
  for (const j of solid) if (leadOf(want[j]).length < leadOf(want[base]).length) base = j;
  const quote = leadOf(want[base]), file = leadOf(lines[hit + base]);
  for (const j of solid) {
    const q = leadOf(want[j]), f = leadOf(lines[hit + j]);
    if (!q.startsWith(quote) || !f.startsWith(file) || q.slice(quote.length) !== f.slice(file.length)) return null;
  }
  const moved: string[] = [];
  for (const l of replace.replace(/\r\n/g, "\n").split("\n")) {
    // A blank line stays as the model wrote it, so an empty replacement still deletes.
    if (!l.trim()) moved.push(l);
    else if (l.startsWith(quote)) moved.push(file + l.slice(quote.length));
    else return null;   // a new line shallower than the quote's base cannot be moved by the same amount
  }
  const block = lines.slice(hit, hit + want.length).join("\n");
  const idx = hit === 0 ? 0 : lines.slice(0, hit).join("\n").length + 1;
  return { next: spliceTextAt(body, text, idx, block, moved.join("\n")), at: hit + 1, file, quote };
}

/** Files whose indentation carries semantics (Python, YAML, Makefiles, indentation-scoped templates
 *  and languages). Text patches on these files stay strictly on exact or uniform-shift matching;
 *  non-indent-sensitive files (.js, .ts, .html, .css, etc.) may also use applyTrimmedUnique. PURE. */
const INDENT_SENSITIVE_EXT_RE = /\.(?:py|pyw|pyi|ya?ml|pug|jade|sass|coffee|litcoffee|haml|slim|nim|hs|lhs|fs|fsx|fsi|ml|mli|mk|makefile)$/i;
const INDENT_SENSITIVE_NAME_RE = /(?:^|[/\\])(?:Makefile|GNUmakefile|makefile|Dockerfile|Justfile|Procfile|Vagrantfile|Rakefile)$/i;
export function isIndentSensitivePath(rel: string): boolean {
  return INDENT_SENSITIVE_EXT_RE.test(rel) || INDENT_SENSITIVE_NAME_RE.test(rel);
}

/** Unique trimmed-line match for non-indentation-sensitive files when exact and uniform-shift failed.
 *  Guards:
 *  - same 400,000 comparison ceiling as applyIndentShifted;
 *  - substance floor: at least 2 non-blank lines, or 1 non-blank line with >= 12 non-whitespace chars
 *    and an alphanumeric identifier (never matches a lone `}` or `);`);
 *  - unique match (once inside `within` if given, else once in the whole file);
 *  - replacement re-anchored to the matched block's minimum indent without slicing code characters. PURE. */
export function applyTrimmedUnique(
  body: string, find: string, replace: string, within?: { from: number; to: number },
): { next: string; at: number; file: string; quote: string } | null {
  const text = body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lines = text.split("\n");
  const want = find.replace(/\r\n/g, "\n").split("\n");
  if (!find.trim() || lines.length * want.length > 400_000) return null;
  const b = want.map((s) => s.trim());
  const solid = b.filter(Boolean);
  if (solid.length === 1) {
    const dense = solid[0].replace(/\s+/g, "");
    if (dense.length < 12 || !/[A-Za-z0-9_]{3,}/.test(solid[0])) return null;
  }
  const a = lines.map((s) => s.trim());
  const hits: number[] = [];
  for (let i = 0; i + b.length <= a.length; i++) {
    let ok = true;
    for (let j = 0; j < b.length && ok; j++) ok = a[i + j] === b[j];
    if (ok) hits.push(i);
  }
  let hit = -1;
  if (within) {
    const inside = hits.filter((i) => i + 1 + want.length - 1 >= within.from && i + 1 <= within.to);
    if (inside.length === 1) hit = inside[0];
    else if (hits.length === 1) hit = hits[0];
  } else if (hits.length === 1) {
    hit = hits[0];
  }
  if (hit === -1) return null;
  const minLead = (arr: string[]): string => {
    let best: string | null = null;
    for (const l of arr) {
      if (!l.trim()) continue;
      const ld = leadOf(l);
      if (best === null || ld.length < best.length) best = ld;
    }
    return best ?? "";
  };
  const fileMin = minLead(lines.slice(hit, hit + want.length));
  const quoteMin = minLead(want);
  const repLines = replace.replace(/\r\n/g, "\n").split("\n");
  const repMin = minLead(repLines);
  const moved = replace === "" ? "" : repLines.map((l) => {
    if (!l.trim()) return l;
    if (l.startsWith(quoteMin)) return fileMin + l.slice(quoteMin.length);
    if (l.startsWith(repMin)) return fileMin + l.slice(repMin.length);
    return fileMin + l.trimStart();
  }).join("\n");
  const block = lines.slice(hit, hit + want.length).join("\n");
  const idx = hit === 0 ? 0 : lines.slice(0, hit).join("\n").length + 1;
  return { next: spliceTextAt(body, text, idx, block, moved), at: hit + 1, file: fileMin, quote: quoteMin };
}

/** File-aware divider-only hunk (`old\n====\nnew`, with no `<<<<` / `>>>>`), used to safely recover
 *  a ranged patch whose body accidentally used `====` as an old/new divider (which would otherwise
 *  corrupt the file by writing literal `====` lines). Never touches Markdown/prose files where `====`
 *  can be a Setext heading underline, and never fires if the existing target range already contains
 *  a `====` line. PURE. */
export function tryDividerOnlyHunk(
  body: string, raw: string, within: { from: number; to: number }, allowUnevenIndent = false,
): { next: string; at: number; find: string; replace: string; reindented?: { file: string; quote: string } } | null {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const mids: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (HUNK_OPEN_RE.test(t) || HUNK_CLOSE_RE.test(t)) return null;
    if (/^={4,}$/.test(t)) mids.push(i);
  }
  if (mids.length !== 1) return null;
  const mid = mids[0];
  const find = lines.slice(0, mid).join("\n");
  const replace = lines.slice(mid + 1).join("\n");
  if (!find.trim()) return null;
  const fileLines = body.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const slice = fileLines.slice(Math.max(0, within.from - 1), Math.min(fileLines.length, within.to));
  if (slice.some((l) => /^={4,}$/.test(l.trim()))) return null;
  const exact = applyTextPatchWithin(body, find, replace, within);
  if (exact.applied) return { next: exact.next, at: exact.at, find, replace };
  const shifted = applyIndentShifted(body, find, replace);
  if (shifted) return { next: shifted.next, at: shifted.at, find, replace, reindented: { file: shifted.file, quote: shifted.quote } };
  if (allowUnevenIndent) {
    const trimmed = applyTrimmedUnique(body, find, replace, within);
    if (trimmed) return { next: trimmed.next, at: trimmed.at, find, replace, reindented: { file: trimmed.file, quote: trimmed.quote } };
  }
  return null;
}

/** A plain text patch (the native `patch_text` tool's): exact first, as always; only when the quote
 *  occurs NOWHERE as written, the indentation-corrected match above (v12.57), and when opted in for
 *  non-indent-sensitive files, applyTrimmedUnique. */
export function applyTextPatchOrShift(
  body: string, find: string, replace: string, allowUnevenIndent = false,
): { next: string; count: number; at: number; reindented?: { file: string; quote: string } } {
  const r = applyTextPatch(body, find, replace);
  if (r.count !== 0) return r;
  const s = applyIndentShifted(body, find, replace);
  if (s) return { next: s.next, count: 0, at: s.at, reindented: { file: s.file, quote: s.quote } };
  if (allowUnevenIndent) {
    const t = applyTrimmedUnique(body, find, replace);
    if (t) return { next: t.next, count: 0, at: t.at, reindented: { file: t.file, quote: t.quote } };
  }
  return r;
}

/**
 * v12.75 (review g4 L3): the patched text with the ORIGINAL file's line endings.
 *
 * A text patch matches on the file with every CR LF read as LF, and writes its result in LF whole: a CRLF file came back LF
 * from its first patch, the quoted hunk and every untouched line with it. A line-range patch kept the CR of the lines it did
 * not touch and gave its own new lines none, so the file ended up with both. The pure appliers above are left as they are (a
 * test holds their output LF); the loop puts the file's own endings back on what they return, here, before it writes.
 *
 * The old and new texts are compared line by line from both ends, a CR before the line break not counted; the lines that
 * are the same keep the ending they had, and the lines in between (the patch) take the ending of the line they replaced,
 * or, for lines put in where none were taken out, of the one before. A last line the file left unterminated has no ending
 * of its own to copy, so it borrows the one before it, and a no-final-newline file stays without one. A file with no CR LF
 * in it comes back exactly as it was given. Pure.
 */
export function keepLineEndings(original: string, patched: string): string {
  if (!original.includes("\r\n") || patched === original) return patched;
  const oEnds = original.endsWith("\n"), pEnds = patched.endsWith("\n");
  const o = (oEnds ? original.slice(0, -1) : original).split("\n");
  const p = (pEnds ? patched.slice(0, -1) : patched).split("\n");
  const bare = (l: string) => (l.endsWith("\r") ? l.slice(0, -1) : l);
  const same = (a: string, b: string) => b === a || b === bare(a);
  /** Did original line `i` end with CR LF? The unterminated last one asks the line before it. */
  const crlf = (i: number) => (i === o.length - 1 && !oEnds ? i > 0 && o[i - 1].endsWith("\r") : o[i].endsWith("\r"));
  const most = Math.min(o.length, p.length);
  let top = 0;
  while (top < most && same(o[top], p[top])) top++;
  let bottom = 0;
  while (bottom < most - top && same(o[o.length - 1 - bottom], p[p.length - 1 - bottom])) bottom++;
  const fresh = top < o.length - bottom ? crlf(top) : crlf(Math.max(0, top - 1));
  const rows: { t: string; cr: boolean }[] = [];
  for (let i = 0; i < top; i++) rows.push({ t: bare(o[i]), cr: crlf(i) });
  for (let j = top; j < p.length - bottom; j++) rows.push({ t: bare(p[j]), cr: fresh });
  for (let i = o.length - bottom; i < o.length; i++) rows.push({ t: bare(o[i]), cr: crlf(i) });
  return rows.map((r, i) => r.t + (r.cr && (i < rows.length - 1 || pEnds) ? "\r" : "")).join("\n") + (pEnds ? "\n" : "");
}

/** One move, copy or delete. `to` is unused by delete. */
export interface FileOpRequest {
  kind: "move" | "copy" | "delete";
  from: string;
  to: string;
  /** A DELIBERATE overwrite of an existing destination. One audited act,
   *  governed by every guard a write is — instead of the delete-then-move
   *  pair the old refusal used to teach, which destroyed the operator's
   *  record.html 29ms after the refusal suggested it (§4.4v). */
  replace?: boolean;
}

export interface ActionPlan {
  /** `labelled` is never set by the parser: the loop sets it when it moves labelledFiles in (v12.73). */
  files: { rel: string; content: string; labelled?: string }[];
  patches: PatchRequest[];
  /** Patch blocks whose header did not parse as `path:from-to`. Kept so the
   *  model can be TOLD, rather than having the block silently vanish. */
  badPatches: string[];
  /** Next version: each badPatches entry's kind, at the same index (badPatchKind), for the record only. */
  badPatchKinds: BadPatchKind[];
  /** Fences with NO label whose body OPENS with a verb (v11.73): the model
   *  put the verb where the content goes, so nothing matched and nothing ran.
   *  The block is NOT executed — promoting it would run something the model
   *  never marked as an action, and would put the parser at odds with the
   *  chat, which draws it as an ordinary code card. It is reported so the
   *  model is told instead of silently losing the step. MEASURED across every
   *  transcript on this machine: 339 unlabelled fences, 8 flagged, all 8
   *  genuinely lost actions, in two different projects. */
  looseActions: string[];
  /** Commands written in PROMPIT's OWN notation (v11.99): a path wrapped in
   *  <angle brackets> copied from the instructions, or a :12-40 line range on
   *  a command that takes none. Each is a sentence for the model, and the
   *  command is NOT run: no path was looked up, so nothing was refused and
   *  nothing counts toward containment. Test 1.9.1 (Qwen 3.5 9B) was
   *  contained on three of these, none of which could name a file. */
  malformed: string[];
  /** `file` blocks written with the path on the line under the fence
   *  (v12.21), by path: already in `files`, listed so the loop can record it. */
  nextLinePaths: string[];
  /** ```<language>:<path> blocks (v12.73), NOT in `files`: a caller that writes them puts them before `files` (so a
   *  `file:` block for the same path is the last version) and writes each only as a new file (labelledHold). */
  labelledFiles: { rel: string; content: string; label: string }[];
  searches: string[];
  /** Each search's options (the media plan's Wave 3, T3), by the same index as `searches`: `glob` from ```search:<glob>,
   *  `regex` when the body's first line is `regex: <pattern>` (then `searches` holds the pattern). */
  searchOpts: Record<number, { glob?: string; regex?: true }>;
  /** `find` (T3): globs whose matching project paths are asked for, one per block. */
  finds: string[];
  /** `meaning` (EMB): questions to search by meaning, each with how many passages it asks for (null: the default).
   *  Parsed in every mode so the count is honest; searched only where the operator lets models, one per step. */
  meanings: { text: string; k: number | null }[];
  runs: string[]; reads: ReadRequest[]; checks: string[];
  /** `outline` requests: the SHAPE of a file (declarations + line numbers)
   *  rather than its contents. Costs about 800 tokens where a whole read costs
   *  2,000, and gives the model the line numbers a ranged read and a patch are
   *  both written against. */
  outlines: string[];
  /** `view` (v11.19): image files the model asks to SEE. Loop and Prop
   *  only, one per step, sent to the engine as an image part. */
  views: string[];
  /** `render` (v11.28): pages to look at in the headless browser. */
  renders: string[];
  /** The media plan's Wave 3 (T5): the lines after the page in the first render block that stands, as written (judged by
   *  parseRenderSteps where the render runs); "" when it has none. A string, not a list: it is no action of its own. */
  renderSteps: string;
  /** `image:<path> [WxH]` (v12.72): images to make, the block's body the prompt. Parsed in every mode so the count is
   *  honest; made only where the operator lets models make images. `size` is as written, judged by the image job.
   *  v12.85: `refs` and `places`, from `ref:` and `place:` lines at the top of the body (mediaDirectives), judged by the job. */
  images: { rel: string; size: string | null; prompt: string; refs?: string[]; places?: { rel: string; at: string; width: number | null }[] }[];
  /** Image blocks with no path on the fence line, kept so the model can be told. */
  badImages: string[];
  /** `video:<path> [WxH] [Ns]` (v12.85): videos to make, the block's body the prompt, as images are. Parsed in every mode
   *  so the count is honest; made only where the operator lets models make videos. `size` and `seconds` are as written,
   *  judged by the video job. `start` and `end`, from `start:` and `end:` lines at the top of the body (mediaDirectives). */
  videos: { rel: string; size: string | null; seconds: number | null; prompt: string; start?: string | null; end?: string | null }[];
  /** Video blocks with no path on the fence line, kept so the model can be told. */
  badVideos: string[];
  /** `record:<path.webm|path.png> [WxH] [Ns]` (next version, "Pump: Record a page as a video"): pages for PROMPIT to
   *  record, with `page:`, `sound:`, `fps:` and `at:` lines in the body. Parsed in every mode so the count is honest;
   *  recorded only where the browser can render and encode. Every part is as written, judged by judgeRecordAsk. */
  records: RecordRequest[];
  /** Record blocks with no path on the fence line, kept so the model can be told. */
  badRecords: string[];
  /** The media plan's Wave 2: pdf-info, pdf-read and pdf-render blocks, as written (PdfRequest). Parsed in every mode so the
   *  count is honest; done only where the browser can render. */
  pdfs: PdfRequest[];
  /** PDF blocks with no path on the fence line. */
  badPdfs: string[];
  /** The media plan's Wave 3 (3E): data-query and archive-info blocks, as written (InspectRequest), judged where they run
   *  (prompit_inspect.ts judgeInspect). Parsed in every mode so the count is honest; done in Pump and Prop runs. */
  inspects: InspectRequest[];
  /** data-query and archive-info blocks with no path on the fence line. */
  badInspects: string[];
  /** The media plan's Wave 3 (3D): render-svg blocks, as written (SvgRequest: the picture or PDF to write, and the body's
   *  lines), judged where they run (prompit_svgrender.ts judgeSvg). Parsed in every mode; done only where the browser renders. */
  svgs: SvgRequest[];
  /** render-svg blocks with no path on the fence line. */
  badSvgs: string[];
  /** The media plan's Wave 3 (3B part 2): edit-image blocks, as written (ImageEditRequest), judged by prompit_imageedit.ts. */
  imageEdits: ImageEditRequest[];
  /** edit-image blocks with no path on the fence line. */
  badImageEdits: string[];
  /** The media plan's Wave 3 (3C): audio-info and edit-audio blocks, judged by prompit_audioedit.ts. */
  audioInfos: AudioInfoRequest[];
  badAudioInfos: string[];
  audioEdits: AudioEditRequest[];
  badAudioEdits: string[];
  /** `video-info:<path.webm>` blocks: inspect metadata and optionally extract frame/contact-sheet PNGs. */
  videoInfos: VideoInfoRequest[];
  badVideoInfos: string[];
  /** `edit-video:<out.webm> [WxH]` blocks: patch-like non-destructive video editing. */
  videoEdits: VideoEditRequest[];
  badVideoEdits: string[];
  /** `transcribe` (AUD): audio files to transcribe, one path per line, as `view` takes them. Parsed in every mode so the
   *  count is honest; transcribed only where the operator lets models transcribe, one per step. */
  transcribes: string[];
  /** `speak` (AUD): legacy text files to speak into a WAV beside them, one path per line, as `transcribe` takes them.
   *  Parsed in every mode so the count is honest; spoken only where models may make speech, one per step. */
  speaks: string[];
  /** `speech:<path.wav> [female|male] [lang]` (AUD): speech WAVs to make directly from inline text or `from: <file>`,
   *  coherent with `image:` and `video:`. Parsed in every mode; made only where models may make speech, one per step. */
  speech: { rel: string; text?: string; from?: string | null; voice?: string | null; language?: string | null }[];
  /** Speech blocks with no path on the fence line, kept so the model can be told. */
  badSpeech: string[];
  /** `tool` (v11.22): operator-registered tools by name, with arguments. */
  tools: { name: string; args: string }[];
  /** `skill` requests: the name of a saved instruction block to load. Parsed
   *  in every mode so the count is honest, acted on only in loop mode. */
  skills: string[];
  /** `list` requests: a folder's entries with size and modified time. It is
   *  the cheapest question in the protocol and the one that was missing: a
   *  real run wrote two sandbox probe scripts, and spent a cycle on them, to
   *  learn a single file's timestamp. */
  lists: string[];
  /** `move` / `copy` / `delete`. Parsed in every mode so the count is honest;
   *  acted on only in loop mode, where they go through the same OS-scoped
   *  child every other write uses. */
  fileOps: FileOpRequest[];
  /** Blocks whose body did not parse as the paths the verb needs. Kept so the
   *  model can be told, rather than the block silently vanishing. */
  badFileOps: string[];
  /** Pump mode only: scripts to run inside the OS-enforced sandbox. Parsed in
   *  every mode so the count is honest, but only ACTED on in loop mode. */
  sandboxes: string[];
  /** The path of a `file:` block whose closing fence never arrived, i.e. the
   *  reply was cut off mid-file. Such a block is NOT written — a half a file is
   *  worse than none — but the caller must be able to SAY so. Silently dropping
   *  it left the model told "no actions were taken", with no idea its file had
   *  been cut off, so it retried at the same length and failed identically. */
  truncatedFile: string | null;
  /** What HAD arrived of that file before the reply was cut off. Held so the
   *  model can be asked for the remainder instead of the whole thing again. */
  truncatedBody: string;
  /** `continue:<path>` blocks: the remainder of a file that was cut off. */
  continues: { rel: string; content: string }[];
  /** `run` blocks refused because they held more than one line. */
  rejectedRuns: string[];
  /** A `run` or `sandbox` block that held ONE script invocation (v12.5):
   *  `deno run [flags] x.js`, `node x.js`, or in a run block a bare script
   *  path. The script is in `sandboxes` and runs exactly as a `sandbox` block
   *  naming it would; `said` is what the block held, so the model can be told
   *  its flags were not used. */
  mappedRuns: { verb: "run" | "sandbox"; said: string; script: string }[];
  taskComplete: boolean; actionCount: number;
  /** Next version: where each item's block opens in the reply parsed (its line index), item for item with that list, so
   *  what PROMPIT did with an item is told to the card of the block it came from (actOutcomes). By position, never by
   *  path: two blocks for one path are two blocks. */
  at: PlanAt;
  /** The line the cut-off block (truncatedFile) opens on, or null. */
  truncatedAt: number | null;
}

/** A ```record: block as written (next version): its path, size and length from the fence line, its `page:`, `sound:`,
 *  `fps:` and `at:` lines (null when absent), and the first line of its body that is none of those (`stray`). */
export interface RecordRequest {
  rel: string; size: string | null; seconds: number | null;
  page: string | null; sound: string | null; fps: string | null; at: string | null;
  stray?: string;
}

/** The media plan's Wave 2: a ```pdf-info:<a.pdf>, ```pdf-read:<a.pdf> (a `pages:` line) or ```pdf-render:<out.png>
 *  (`src:`, `page:` or `grid:`, `dpi:` lines) block, as written; judged by prompit_pdf.ts judgePdfAsk. */
/** The media plan's Wave 3 (3E): a data-query (verb "data") or archive-info (verb "archive") block: the path on its fence
 *  line and its body as written. */
export interface InspectRequest { verb: "data" | "archive" | "doc" | "image"; rel: string; body: string }
/** An inspect block's fence word (3E's two, 3A's doc-read, 3B's image-info). */
export const inspectVerbWord = (v: InspectRequest["verb"]): "data-query" | "archive-info" | "doc-read" | "image-info" =>
  v === "data" ? "data-query" : v === "archive" ? "archive-info" : v === "image" ? "image-info" : "doc-read";
/** The media plan's Wave 3 (3D): one render-svg block, `rel` the .png or .pdf to write and `body` its lines as written. */
export interface SvgRequest { rel: string; body: string }
/** The media plan's Wave 3 (3B part 2): one edit-image block, `rel` the output picture (.png/.jpg/.webp) and `body` its lines. */
export interface ImageEditRequest { rel: string; body: string }
/** The media plan's Wave 3 (3C): audio-info and edit-audio blocks. */
export interface AudioInfoRequest { rel: string; body: string }
export interface AudioEditRequest { rel: string; body: string }

export interface PdfRequest {
  /** "print" is an html-to-pdf block: a page of the project printed to a PDF by the render's browser. "edit" is an
   *  edit-pdf block: its lines that may come more than once (merge, rotate, stamp, overlay, redact) are in `edits`. */
  verb: "info" | "read" | "render" | "print" | "edit"; rel: string;
  src: string | null; pages: string | null; page: string | null; grid: string | null; dpi: string | null;
  edits?: [string, string][];
  stray?: string;
}
/** The word a pdf block's fence starts with: pdf-info, pdf-read, pdf-render, html-to-pdf for a print, edit-pdf. */
export const pdfVerbWord = (verb: PdfRequest["verb"]): string => verb === "print" ? "html-to-pdf" : verb === "edit" ? "edit-pdf" : `pdf-${verb}`;
/** The lines an edit-pdf block may give more than once. */
export const PDF_EDIT_KEYS = ["merge", "rotate", "stamp", "overlay", "redact"] as const;
/** The full form a refused or malformed pdf block is answered with. Its numbers are prompit_pdf.ts's (held equal by a
 *  test: this module sits below that one). */
export const PDF_FORM = "```pdf-info:docs/report.pdf, then close the fence on the next line (pages, sizes, metadata, outline); ```pdf-read:docs/report.pdf " +
  "with an optional line pages: 1-5 (the default; at most 20 pages, such as 2, 4-6), then close the fence; ```pdf-render:shots/page1.png " +
  "with a line src: docs/report.pdf and page: 1 (or grid: 1-6 for up to 6 pages side by side), an optional dpi: 72 to 200 (default 110), " +
  "then close the fence; ```html-to-pdf:docs/report.pdf with a line src: site/report.html (a page of the project, printed as it draws; " +
  "a link to the web stops it, so write addresses as text), then close the fence; ```edit-pdf:docs/new.pdf with a line src: docs/report.pdf " +
  "and any of: merge: docs/more.pdf (up to 5, their pages after src's), pages: 3, 1-2 (keep and order, numbered through all of them), " +
  "rotate: 90 (or 180, 270; then optional pages such as 1-3), stamp: DRAFT top-right (text, then where: top-left, top, top-right, left, " +
  "center, right, bottom-left, bottom, bottom-right; then optional pages), overlay: img/logo.png bottom-right 20 (a .png, where, its width " +
  "as a percent of the page; then optional pages), redact: 2 10,20,30,5 (a page of the new PDF, then boxes x,y,width,height as percents " +
  "of the page as seen, from its top left: what is under them is removed, the page becomes a picture), then close the fence. One per step; " +
  "at most 24 infos, 24 reads, 48 renders, 12 prints and 12 edits a run";

/** The media plan's Wave 2: `pdf_info`, `pdf_read` and `pdf_render` as native calls, offered only where the pdf verbs are
 *  (withPdfTools). Each maps to the very fence a model types (toolCallToFence). */
export const PDF_TOOLS: unknown[] = [
  { type: "function", function: { name: "pdf_info", description: "Pages, page sizes, metadata and outline of one .pdf in the project. One PDF verb per step.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "pdf_read", description: "The text of one .pdf in the project, page by page (pages such as 1-5; default 1-5, at most 20). One PDF verb per step.", parameters: { type: "object", properties: { path: { type: "string" }, pages: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "pdf_render", description: "Draw one page (page) or up to six (grid, such as 1-6) of a .pdf (src) as a .png at path, to view it. One PDF verb per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, page: { type: "number" }, grid: { type: "string" }, dpi: { type: "number" } }, required: ["path", "src"] } } },
  { type: "function", function: { name: "html_to_pdf", description: "Print one .html page of the project (src) to a .pdf at path, as it draws. Write web addresses as text: a link stops it. One PDF verb per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" } }, required: ["path", "src"] } } },
  { type: "function", function: { name: "edit_pdf", description: "Write a new .pdf at path from a .pdf (src): merge (other .pdfs after it), pages (keep and order, such as 3, 1-2), rotate (such as 90 1-3), stamp (text then where, such as DRAFT top-right), overlay (a .png, where, width percent, such as img/logo.png bottom-right 20), redact (a page then boxes x,y,w,h in percent from the top left, such as 2 10,20,30,5: removed for good). Lists take one line each. One PDF verb per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, merge: { type: "array", items: { type: "string" } }, pages: { type: "string" }, rotate: { type: "array", items: { type: "string" } }, stamp: { type: "array", items: { type: "string" } }, overlay: { type: "array", items: { type: "string" } }, redact: { type: "array", items: { type: "string" } } }, required: ["path", "src"] } } },
];
/** The media plan's Wave 3 (3E): the full forms a refused data-query or archive-info block is answered with. Their numbers
 *  are prompit_inspect.ts's caps (DQ_MAX_WHERE, DQ_MAX_AGGS, DQ_MAX_SHOWN_ROWS), held equal by a test. */
export const DATA_FORM = "```data-query:data/sales.csv, then lines (all optional, none = the file's shape): where: region = North (up to " +
  `3; = != > >= < <= ~ for contains), group: product, sum: amount (or avg, min, max; up to 4), columns: name, amount, ` +
  `sort: amount desc, rows: 20 (up to 50), then close the fence on its own line`;
export const ARCHIVE_FORM = "```archive-info:files/pack.zip (or .tar, .tar.gz, .tgz), then optionally read: docs/readme.txt (one entry's exact name, " +
  "as the list shows it), then close the fence on its own line";
/** The media plan's Wave 3 (3A): the full form a refused doc-read block is answered with. Its number is prompit_docread.ts's
 *  DOC_ANSWER_MAX_CHARS, held equal by a test. */
export const DOC_FORM = "```doc-read:docs/report.docx (or a .pptx, .xlsx or .epub; never a macro file such as .docm), then optionally " +
  "from: 24000 (where to start in its text; an answer is 24,000 characters at most and says where the next starts), then close the fence on its own line";
/** The media plan's Wave 3 (3B): the full form a refused image-info block is answered with. */
export const IMAGE_INFO_FORM = "```image-info:img/photo.jpg (or a .png, .gif or .webp), with no lines, then close the fence on its own line";
/** The media plan's Wave 3 (3D): the full form a refused render-svg block is answered with. Its numbers are
 *  prompit_svgrender.ts's (SVG_MIN_SIDE, SVG_MAX_SIDE), held equal by a test. */
export const SVG_FORM = "```render-svg:img/diagram.png (or a .pdf), then a line src: img/diagram.svg and optionally width: 1200 (16 to 4096 " +
  "pixels; the default is the drawing's own width), then close the fence on its own line";
/** The media plan's Wave 3 (3B part 2): the full form a refused edit-image block is answered with. */
export const IMAGE_EDIT_FORM = "```edit-image:img/out.png (or .jpg/.jpeg/.webp, never outbox/), then src: img/in.png plus any of " +
  "crop: x,y,w,h (px or %), resize: WxH (or width:/height:, 16..4096), rotate: 90|180|270, flip: h|v, quality: 1..100, " +
  "box: x,y,w,h [color] [label], arrow: x1,y1,x2,y2 [color], text: x,y [color] <label>, grid: <img2> (up to 3), or diff: <img2> (.png out), then close the fence";
/** The media plan's Wave 3 (3C): forms shown on refused audio-info / edit-audio blocks. */
export const AUDIO_INFO_FORM = "```audio-info:audio/clip.wav (or .flac/.mp3/.ogg/.webm/.mp4), optionally waveform: audio/wave.png, then close the fence";
export const AUDIO_EDIT_FORM = "```edit-audio:audio/out.wav (never outbox/), then src: <audio|video> plus optional " +
  "trim:, cut:, concat:, crossfade:, normalize:, gain:, hpf:, eq:, fade:, mix:, rate:, channels:, then close the fence";

/** The media plan's Wave 3 (3E): `data_query` and `archive_info` as native calls, offered in Pump and Prop runs. Each maps
 *  to the very fence a model types (toolCallToFence). */
export const INSPECT_TOOLS: unknown[] = [
  { type: "function", function: { name: "data_query", description: "Ask one .csv, .tsv or .jsonl file of the project a question: no lines gives its columns and first rows; lines such as where: region = North, group: product, sum: amount (or avg, min, max), columns: a, b, sort: amount desc, rows: 20. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, lines: { type: "array", items: { type: "string" } } }, required: ["path"] } } },
  { type: "function", function: { name: "doc_read", description: "Read the text of one .docx, .pptx, .xlsx (cell values) or .epub of the project, 24,000 characters at a time; from is where to start (the answer says where the next part starts). One per step.", parameters: { type: "object", properties: { path: { type: "string" }, from: { type: "integer" } }, required: ["path"] } } },
  { type: "function", function: { name: "image_info", description: "Say what one .png, .jpg, .gif or .webp of the project is (its size, its frames) and what it hides (camera, place, time, words). No pixel is decoded. One per step.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "archive_info", description: "List what is in one .zip, .tar, .tar.gz or .tgz of the project, or read one text entry of it (read: its exact name). Nothing is extracted. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, read: { type: "string" } }, required: ["path"] } } },
];
/** The media plan's Wave 3 (3D): `render_svg` as a native call, offered where the browser renders. It maps to the very
 *  fence a model types (toolCallToFence). */
export const SVG_TOOL = { type: "function", function: { name: "render_svg", description: "Draw one .svg of the project (src) as a .png or a one-page .pdf at path, optionally width pixels wide (16 to 4096). Its scripts and outside links are never run or fetched. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, width: { type: "integer" } }, required: ["path", "src"] } } };
/** The run's tool list with render_svg added, when `on` and the list is sent at all; in place, as withPdfTools. */
export function withSvgTool(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on || tools.includes(SVG_TOOL)) return;
  const at = tools.findIndex((x) => (x as { function?: { name?: string } }).function?.name === "task_complete");
  if (at < 0) tools.push(SVG_TOOL); else tools.splice(at, 0, SVG_TOOL);
}
/** The media plan's Wave 3 (3B part 2): `edit_image` as a native call, offered where the browser renders. */
export const IMAGE_EDIT_TOOL = { type: "function", function: { name: "edit_image", description: "Edit one picture of the project (.png/.jpg/.webp) to path (never outbox/): crop, resize/width/height (16..4096), rotate (90|180|270), flip (h|v), quality (1..100), box/arrow/text annotations, labelled 2–4 image contact sheet (grid), or exact lossless pixel diff (diff → .png). Re-encoding strips EXIF/GPS. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, crop: { type: "string" }, resize: { type: "string" }, width: { type: "integer" }, height: { type: "integer" }, rotate: { type: "integer" }, flip: { type: "string" }, quality: { type: "integer" }, boxes: { type: "array", items: { type: "string" } }, arrows: { type: "array", items: { type: "string" } }, texts: { type: "array", items: { type: "string" } }, grid: { type: "array", items: { type: "string" } }, diff: { type: "string" } }, required: ["path", "src"] } } };
/** The run's tool list with edit_image added, when `on` and the list is sent at all; in place, as withSvgTool. */
export function withImageEditTool(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on || tools.includes(IMAGE_EDIT_TOOL)) return;
  const at = tools.findIndex((x) => (x as { function?: { name?: string } }).function?.name === "task_complete");
  if (at < 0) tools.push(IMAGE_EDIT_TOOL); else tools.splice(at, 0, IMAGE_EDIT_TOOL);
}
/** The media plan's Wave 3 (3C): `audio_info` and `edit_audio` as native calls, offered where the browser renders. */
export const AUDIO_EDIT_TOOLS: unknown[] = [
  { type: "function", function: { name: "audio_info", description: "Inspect duration, sample rate, channels, peak and RMS dBFS of a .wav/.flac/.mp3/.ogg/.webm/.mp4 file, optionally writing a waveform PNG (waveform) to inspect with view. One per step.", parameters: { type: "object", properties: { path: { type: "string" }, waveform: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "edit_audio", description: "Edit/normalize/splice/mix audio or extract audio from a .webm/.mp4 video to a clean 16-bit PCM .wav at path (never outbox/): trim, cuts, concats, crossfade, normalize (-24..-1 dBFS), gain, hpf (20..500 Hz), eq (low,mid,high dB), fade, mixes, rate (16000|24000|44100|48000), channels (1|2). One per step.", parameters: { type: "object", properties: { path: { type: "string" }, src: { type: "string" }, trim: { type: "string" }, cuts: { type: "array", items: { type: "string" } }, concats: { type: "array", items: { type: "string" } }, crossfade: { type: "string" }, normalize: { type: "number" }, gain: { type: "number" }, hpf: { type: "number" }, eq: { type: "string" }, fade: { type: "string" }, mixes: { type: "array", items: { type: "string" } }, rate: { type: "integer" }, channels: { type: "integer" } }, required: ["path", "src"] } } },
];
export function withAudioEditTools(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on) return;
  for (const t of AUDIO_EDIT_TOOLS) {
    if (tools.includes(t)) continue;
    const at = tools.findIndex((x) => (x as { function?: { name?: string } }).function?.name === "task_complete");
    if (at < 0) tools.push(t); else tools.splice(at, 0, t);
  }
}

/** The run's tool list with the inspect tools added, when `on` and the list is sent at all; in place, as withPdfTools. */
export function withInspectTools(tools: unknown[] | undefined, on: boolean): void {
  if (!tools || !on) return;
  for (const t of INSPECT_TOOLS) {
    if (tools.includes(t)) continue;
    const at = tools.findIndex((x) => (x as { function?: { name?: string } }).function?.name === "task_complete");
    if (at < 0) tools.push(t); else tools.splice(at, 0, t);
  }
}

/** The run's tool list with the pdf tools added, when `on` and the list is sent at all; in place, as withRecordTool.
 *  When `renderOk` is false, only the Chrome-free PDF tools (pdf_info, pdf_read, edit_pdf) are offered. */
export function withPdfTools(tools: unknown[] | undefined, on: boolean, renderOk = on): void {
  if (!tools || !on) return;
  for (const t of PDF_TOOLS) {
    const name = (t as { function?: { name?: string } }).function?.name ?? "";
    if (!renderOk && (name === "pdf_render" || name === "html_to_pdf")) continue;
    if (tools.includes(t)) continue;
    const at = tools.findIndex((x) => (x as { function?: { name?: string } }).function?.name === "task_complete");
    if (at < 0) tools.push(t); else tools.splice(at, 0, t);
  }
}

/** A ```video-info:<path.webm> block: metadata inspection + optional frame or 6-frame contact-sheet extraction. */
export interface VideoInfoRequest {
  rel: string;
  frameAt: string | null;
  frameOut: string | null;
  gridOut: string | null;
  stray?: string;
}

/** A ```edit-video:<out.webm> [WxH] block: declarative patch-like video editing. */
export interface VideoEditRequest {
  rel: string; size: string | null; src: string | null;
  trim: string | null; cuts: string[]; replaces: string[]; concats: string[];
  transition: string | null; speed: string | null; fit: string | null; crop: string | null;
  captions: string | null; cues: string[]; captionStyle: string | null;
  overlays: string[]; audio: string | null; sound: string | null; fade: string | null; fps: string | null;
  stray?: string;
}

export const VIDEO_EDIT_FORM = "```edit-video:clips/final.webm (or .mp4) [WxH], with src: clips/in.webm (or .mp4) and optional lines " +
  "(trim:, cut:, replace:, concat:, transition:, speed:, fit:, crop:, captions:, caption:, caption-style:, overlay:, audio:, sound:, fade:, fps:), then close the fence";

/** The full form a refused or malformed record block is answered with (next version): everything the short PAGE
 *  RECORDINGS note leaves out. Its numbers are prompit_pagevideo.ts's (RECORD_SIZES, the seconds, RECORD_FPS, the counts
 *  per run), held equal to them by a test: this module sits below that one and imports nothing from it. */
export const RECORD_FORM = "```record:clips/chart.webm 1280x720 8s, a line page: charts/sales.html below it, then close the fence. " +
  ".webm is a video, .png a picture, .mp4 a video too (H.264, where this machine's browser can make one). Sizes: 1280x720 (the default), 1280x736, 640x360, 720x1280, 736x1280, 360x640, 1024x1024, 1920x1080. Length: 1 to 20 seconds " +
  "(default 5). Optional lines: sound: clips/voice.wav (a .wav in the project, for a video), fps: 12 or 24 (default 24), " +
  "and for a picture at: 2s (a page time from 0 to 20 seconds). At most 4 videos and 12 pictures a run";

/** Next version: the lists of an ActionPlan that hold items, each with its block lines (ActionPlan.at). */
export type PlanAtKind = "files" | "continues" | "labelledFiles" | "patches" | "badPatches" | "searches" | "finds" | "meanings" | "runs" |
  "reads" | "checks" | "outlines" | "views" | "renders" | "images" | "badImages" | "videos" | "badVideos" | "records" | "badRecords" | "pdfs" | "badPdfs" | "inspects" | "badInspects" | "svgs" | "badSvgs" | "imageEdits" | "badImageEdits" | "audioInfos" | "badAudioInfos" | "audioEdits" | "badAudioEdits" | "videoInfos" | "badVideoInfos" | "videoEdits" | "badVideoEdits" | "transcribes" | "speaks" | "speech" | "badSpeech" | "tools" |
  "skills" | "lists" | "fileOps" | "badFileOps" | "sandboxes" | "rejectedRuns";
export type PlanAt = Record<PlanAtKind, number[]>;

/**
 * Split `path` or `path:from-to` or `path:from` into a read request.
 *
 * The line spec is recognised only when it is DIGITS at the very end, so a
 * Windows-style `C:/x/y.js` or a path with a colon in a folder name still reads
 * as a plain path. An unparseable suffix is left as part of the path on
 * purpose: the read then fails with "file not found" naming what was asked for,
 * which is a better error than silently reading a different file.
 */
export function parseReadTarget(raw: string): ReadRequest {
  const m = /^(.*\S)\s*:\s*(\d+)(?:\s*-\s*(\d+))?$/.exec(raw.trim());
  if (!m) return { rel: raw.trim(), from: null, to: null };
  const from = Number(m[2]);
  const to = m[3] === undefined ? from : Number(m[3]);
  if (!(from >= 1) || !(to >= from)) return { rel: raw.trim(), from: null, to: null };
  return { rel: m[1].trim(), from, to };
}

/** `path:from-to` for a patch, or `path:N` for exactly one line (v11.18).
 *  A line number is REQUIRED: a patch without one would be a whole-file
 *  write wearing a different name, and the model should use `file:` for
 *  that. The single-line form is unambiguous (from = to), and refusing it
 *  cost a whole step per attempt — measured on a real run as groups of
 *  patches interleaved with refusals of the same patch, resent as N-N. */
export function parsePatchTarget(raw: string): { rel: string; from: number; to: number } | null {
  const m = /^(.*\S)\s*:\s*(\d+)(?:\s*-\s*(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const from = Number(m[2]), to = m[3] === undefined ? from : Number(m[3]);
  if (!(from >= 1) || !(to >= from)) return null;
  return { rel: m[1].trim(), from, to };
}

/** A model drifting out of PROMPIT's protocol into its NATIVE tool-call
 *  syntax — <tool_call>, <function=...>, the chat-template forms. PROMPIT
 *  deliberately does not execute that syntax (two parsers on the thing that
 *  writes files is how ambiguity ships), but it should say so to the model
 *  instead of a generic "no actions were taken". Detection ignores fenced
 *  bodies: a file the model WRITES may legitimately contain these strings. */
// v12.75 (review g4 L13): `^\s*<` at every line start, where `\s` also takes the line breaks, made a reply of blank lines cost
// the square of its length (100,000 newlines took 6 s): each line start walked the rest of the run. The spaces before the tag
// are now the ones that are not a line break of any kind, so every line start stops at the next one. The same text matches:
// a tag after blank lines still opens a line of its own, and that line is the match.
export const FOREIGN_TOOL_RE = new RegExp("^[^\\S\\r\\n" + String.fromCharCode(0x2028, 0x2029) + "]*<\\/?(?:tool_call|function[=_>]|\\|tool[_▁]?call\\|)", "im");

/** Next version: the tool-call TOKENS of a chat template with a bar in them (Gemma 4 writes `<|tool_call>call:render` and
 *  closes with `<tool_call|>`). They are special tokens, never prose, so they count anywhere on a line: a one-line call
 *  glued after a sentence was missed by the line-start rule above, and the message ended with nothing said. */
export const FOREIGN_TOOL_TOKEN_RE = /<\|tool[_▁]?call\|?>|<tool[_▁]?call\|>/i;

export function usedForeignToolSyntax(text: string): boolean {
  const outsideFences = text.replace(/```[\s\S]*?(?:```|$)/g, "");
  return FOREIGN_TOOL_RE.test(outsideFences) || FOREIGN_TOOL_TOKEN_RE.test(outsideFences);
}

/** Standalone XML/bar tool-call wrapper lines (e.g. `<tool_call>`, `<function=write_file>`, `<parameter=content>`,
 *  `</parameter></function></tool_call>`) outside fenced blocks. Linear-time: each tag is delimited by `>`. */
const FOREIGN_TOOL_WRAPPER_LINE_RE =
  /^[ \t]*(?:<\/?(?:tool_call|function(?:[=_>\s][^>\n]*)?|parameter(?:[=_>\s][^>\n]*)?|invoke(?:[=_>\s][^>\n]*)?|\|tool[_▁]?call\|?|tool[_▁]?call\|)>[ \t]*)+$/i;

/** Strip bare tool-call open/close tags glued to the end of a single line, in strictly O(N) time. */
function stripTrailingToolTags(line: string): string {
  let s = line;
  while (s.length) {
    const t = s.trimEnd();
    if (!t.endsWith(">")) break;
    const next = t.replace(/(?:<\/?(?:tool_call|\|tool[_▁]?call\|?)>|<tool[_▁]?call\|>)$/i, "");
    if (next === t) break;
    s = next;
  }
  return s === line ? line : s.trimEnd();
}

/** Strip standalone foreign tool-call wrapper lines outside fenced code blocks so that when a reply's fenced actions
 *  succeeded inside `<tool_call>` wrappers, the model's conversation history does not keep repeating those wrappers
 *  in-context on every subsequent step. Code inside fenced blocks is never modified. PURE. */
export function stripForeignToolWrappers(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fenceLen = 0;
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const f = /^[ \t]*(`{3,})([^`\n]*)$/.exec(line);
    if (fenceLen === 0) {
      if (f) { fenceLen = f[1].length; out.push(raw); continue; }
      if (FOREIGN_TOOL_WRAPPER_LINE_RE.test(line)) continue;
      // Strip bare tool-call open/close tags glued to the end of a prose line (e.g. "...one by one.<tool_call>"),
      // while leaving mid-sentence prose mentions untouched.
      const trimmedEnd = stripTrailingToolTags(line);
      if (trimmedEnd !== line) { if (trimmedEnd.trim()) out.push(trimmedEnd); continue; }
      out.push(raw);
    } else {
      out.push(raw);
      if (f && f[1].length >= fenceLen && f[2].trim() === "") fenceLen = 0;
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Next version (Windows check, 8 December 2026): the LOOKS a reply asked for in a chat template's own tool-call tokens,
 *  as the fenced blocks they stand for. Gemma 4 12B wrote `<|tool_call>call:render` ... `<tool_call|>` in five of nine
 *  messages when no tool list was sent, in three shapes: the paths on the lines under the name, `call:list{path:"."}`, and
 *  `call:render:index.html`. Only the six look verbs are read (list, read, outline, search, sandbox, render): they change
 *  nothing, and each runs through the same look, fences and walls as a block the model had fenced itself. A call by any
 *  other name, one never closed, and one with nothing usable in it are counted in `unmapped` and run nothing. Calls inside
 *  a fenced block are text (a file may hold them). The same block twice is given once; at most 8 blocks. PURE. */
export function nativeLookCallsToText(rawText: string): { text: string; n: number; unmapped: number } {
  const outside = rawText.replace(/```[\s\S]*?(?:```|$)/g, "");
  const re = /<\|tool[_▁]?call\|?>\s*call:([A-Za-z_]+)([\s\S]*?)<tool[_▁]?call\|>/g;
  const blocks: string[] = [];
  let unmapped = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(outside)) !== null) {
    const verb = m[1].toLowerCase();
    if (!/^(?:read|outline|list|search|sandbox|render)$/.test(verb)) { unmapped++; continue; }
    const rest = m[2].trim();
    let values: string[];
    if (rest.startsWith("{")) {
      values = [];
      const q = /(?:<\|"\|>|")([^"\n<]*)(?:<\|"\|>|")/g;
      let v: RegExpExecArray | null;
      while ((v = q.exec(rest)) !== null) values.push(v[1]);
    } else if (rest.startsWith(":")) {
      values = [rest.slice(1).split("{")[0]];
    } else {
      values = rest.split("\n");
    }
    values = values.map((v) => v.trim()).filter(Boolean);
    if (!values.length && verb === "list") values = ["."];
    if (verb === "search" || verb === "render" || verb === "sandbox") values = values.slice(0, 1);
    if (!values.length || values.some((v) => v.length > 300 || /[`\r\n<>{}]/.test(v))) { unmapped++; continue; }
    const block = "```" + verb + "\n" + values.join("\n") + "\n```";
    if (!blocks.includes(block) && blocks.length < 8) blocks.push(block);
  }
  return { text: blocks.join("\n"), n: blocks.length, unmapped };
}

/** Schema-derived parameter types for every registered native PROMPIT tool (single source of truth for XML coercion
 *  in extractRawToolCalls, plus aliases). Derived from the tool definitions themselves so newly added tools never drift. */
type ToolSchemaDef = { function?: { name?: string; parameters?: { properties?: Record<string, { type?: string }> } } };
const ALL_REGISTERED_TOOLS: readonly unknown[] = [
  ...LOOP_TOOLS, RENDER_TOOL, RECORD_TOOL, VIDEO_INFO_TOOL, EDIT_VIDEO_TOOL,
  ...PDF_TOOLS, ...INSPECT_TOOLS, SVG_TOOL, IMAGE_EDIT_TOOL, ...AUDIO_EDIT_TOOLS,
];
const TOOL_PARAM_TYPES: ReadonlyMap<string, Readonly<Record<string, string>>> = (() => {
  const map = new Map<string, Record<string, string>>();
  for (const raw of ALL_REGISTERED_TOOLS) {
    const fn = (raw as ToolSchemaDef)?.function;
    if (!fn?.name) continue;
    const props: Record<string, string> = {};
    for (const [k, v] of Object.entries(fn.parameters?.properties ?? {})) {
      if (typeof v?.type === "string") props[k] = v.type;
    }
    map.set(fn.name.toLowerCase(), props);
  }
  const alias = (name: string, target: string) => { const t = map.get(target); if (t) map.set(name, { ...t }); };
  alias("read", "read_file");
  alias("write", "write_file");
  alias("speak", "make_speech");
  // `patch` accepts either patch_lines (from/to integer, content string) or patch_text (find/replace strings).
  map.set("patch", { ...(map.get("patch_lines") ?? {}), ...(map.get("patch_text") ?? {}) });
  return map;
})();

/** Every native tool name (and accepted alias) PROMPIT maps via toolCallToFence, for parity checks with the UI. */
export const ALL_NATIVE_TOOL_NAMES: readonly string[] = [...TOOL_PARAM_TYPES.keys()];

/** Parse a Gemma-style argument object (`{path:<|"|>a.pdf<|"|>, page:2}` or standard JSON) into a JSON string, or null. */
function parseGemmaObject(raw: string): string | null {
  const t = raw.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(t);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify(parsed);
  } catch { /* fall through to Gemma `<|"|>` / unquoted-key parser */ }
  // Replace Gemma's `<|"|>` delimiters with JSON quotes after escaping raw quotes inside them, then quote bare keys
  // outside quoted strings (so JS/JSON/prose values containing `{a: 1}` or `, key: val` are never corrupted).
  const withStrings = t.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_, inner: string) => JSON.stringify(inner));
  const norm = withStrings.replace(/"(?:\\.|[^"\\])*"|([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g,
    (m, pre, key, post) => key ? `${pre}"${key}"${post}` : m);
  try {
    const parsed = JSON.parse(norm);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify(parsed);
  } catch { /* unparseable */ }
  return null;
}

/** Next version: recover cleanly-closed raw native tool calls emitted as text outside fenced code blocks
 *  (Qwen `<tool_call><function=NAME><parameter=K>V</parameter></function></tool_call>`, JSON
 *  `<tool_call>{"name":...,"arguments":...}</tool_call>`, bare `<function=NAME>...</function>`, and Gemma
 *  `<|tool_call>call:...<tool_call|>`). Every recovered call is mapped through `toolCallToFence` onto the
 *  exact same fenced block the model could have typed, so there is NO second executor and every guard
 *  applies identically. Fenced code blocks are never scanned; `<tool_call>` wrapping an existing fenced block
 *  is left alone for `stripForeignToolWrappers` / `FOREIGN_TOOL_BESIDE_NOTE`; malformed, unclosed or unknown
 *  calls are counted in `unmapped` and stay in `stripped` so `remainingForeign` stays true. Duplicate calls
 *  already present as fenced blocks in `rawText` are not emitted twice. PURE. */
export function extractRawToolCalls(rawText: string): {
  text: string;
  recovered: number;
  unmapped: string[];
  stripped: string;
  remainingForeign: boolean;
} {
  if (!usedForeignToolSyntax(rawText)) {
    return { text: "", recovered: 0, unmapped: [], stripped: rawText, remainingForeign: false };
  }
  // Collect character spans outside every fenced code block, matching extractFileFences's 3-backtick nesting
  // rule so a <tool_call> inside a written markdown file (even after an inner ```xml ... ``` block) is NEVER parsed.
  // Only inside a CLOSED `<function=...>...<parameter=...>...</parameter>...</function>` span outside fences are
  // backticks inside parameter values kept out of top-level fence tracking (a stray unclosed `<parameter=` in prose
  // can NEVER suppress fence tracking for a later `file:` block).
  const outsideSpans: { start: number; end: number }[] = [];
  {
    const lines = rawText.split("\n");
    const lowerLines = lines.map((l) => l.toLowerCase());
    let fenceLen = 0, isFileFence = false, depth = 0, xmlFnEndLine = -1, inXmlParam = false, pos = 0, segStart = -1;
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
          isFileFence = /^(?:file|continue):/i.test(info) || labelledFileInfo(info) !== null || nextLineFileAt(lines, i) !== null;
          depth = 0;
          xmlFnEndLine = -1;
          inXmlParam = false;
        } else {
          if (segStart === -1) segStart = pos;
          const lowLine = lowerLines[i];
          if (xmlFnEndLine < i && lowLine.includes("<function=")) {
            for (let k = i; k < lowerLines.length; k++) {
              if (k > i && lowerLines[k].includes("<function=")) break;
              if (lowerLines[k].includes("</function>")) { xmlFnEndLine = k; break; }
            }
          }
          if (xmlFnEndLine >= i) {
            const lastOpen = lowLine.lastIndexOf("<parameter=");
            const lastClose = Math.max(lowLine.lastIndexOf("</parameter>"), lowLine.lastIndexOf("</function>"), lowLine.lastIndexOf("</tool_call>"));
            if (lastOpen > lastClose) inXmlParam = true;
            else if (lastClose > lastOpen) inXmlParam = false;
          }
        }
      } else if (f) {
        const info = f[2].trim();
        if (isFileFence && fenceLen === 3) {
          if (fenceNests(info)) depth++;
          else if (depth > 0) depth--;
          else if (!info && bareFenceOpensInner(lines, i)) depth++;
          else if (!info) { fenceLen = 0; isFileFence = false; }
        } else if (f[1].length >= fenceLen && info === "") {
          fenceLen = 0;
          isFileFence = false;
        }
      }
      pos += lineLen;
    }
    if (segStart !== -1) outsideSpans.push({ start: segStart, end: pos });
  }
  const stripEdgeNewline = (v: string): string => {
    let s = v;
    if (s.startsWith("\r\n")) s = s.slice(2); else if (s.startsWith("\n")) s = s.slice(1);
    if (s.endsWith("\r\n")) s = s.slice(0, -2); else if (s.endsWith("\n")) s = s.slice(0, -1);
    return s;
  };
  const coerceXmlArg = (tool: string, key: string, val: string): unknown => {
    const schema = TOOL_PARAM_TYPES.get(tool.toLowerCase());
    const typ = schema?.[key] ?? schema?.[key.toLowerCase()];
    if (typ === "integer") {
      if (/^[ \t]*-?\d+[ \t]*$/.test(val)) return Number(val.trim());
    } else if (typ === "number") {
      if (/^[ \t]*-?\d+(?:\.\d+)?[ \t]*$/.test(val)) return Number(val.trim());
    } else if (typ === "boolean") {
      if (/^[ \t]*(?:true|false)[ \t]*$/i.test(val)) return val.trim().toLowerCase() === "true";
    } else if (typ === "array") {
      if (val.trim().startsWith("[")) {
        try { const parsed = JSON.parse(val); if (Array.isArray(parsed)) return parsed; } catch { /* keep string */ }
      }
    }
    return val;
  };
  const parseXmlFunctions = (body: string): { name: string; args: Record<string, unknown> }[] => {
    const out: { name: string; args: Record<string, unknown> }[] = [];
    let p = 0;
    const lower = body.toLowerCase();
    while (p < body.length) {
      const fnIdx = lower.indexOf("<function=", p);
      if (fnIdx === -1) break;
      const gt = body.indexOf(">", fnIdx);
      if (gt === -1) break;
      const closeFn = lower.indexOf("</function>", gt + 1);
      if (closeFn === -1) break;
      const name = body.slice(fnIdx + 10, gt).trim().replace(/^["']|["']$/g, "");
      const inner = body.slice(gt + 1, closeFn);
      const innerLow = inner.toLowerCase();
      const args: Record<string, unknown> = {};
      let q = 0;
      while (q < inner.length) {
        const pi = innerLow.indexOf("<parameter=", q);
        if (pi === -1) break;
        const pgt = inner.indexOf(">", pi);
        if (pgt === -1) break;
        const pend = innerLow.indexOf("</parameter>", pgt + 1);
        if (pend === -1) break;
        const key = inner.slice(pi + 11, pgt).trim().replace(/^["']|["']$/g, "");
        const rawVal = stripEdgeNewline(inner.slice(pgt + 1, pend));
        if (key) args[key] = coerceXmlArg(name, key, rawVal);
        q = pend + 12;
      }
      if (name) out.push({ name, args });
      p = closeFn + 11;
    }
    return out;
  };
  const parseJsonCall = (body: string): { name: string; argsJson: string } | null => {
    const t = body.trim();
    if (!t.startsWith("{")) return null;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) return null;
      const rawArgs = obj.arguments !== undefined ? obj.arguments : obj.parameters;
      if (rawArgs === undefined) return { name, argsJson: "{}" };
      if (typeof rawArgs === "string") return { name, argsJson: rawArgs };
      if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return { name, argsJson: JSON.stringify(rawArgs) };
      return null;
    } catch { return null; }
  };

  const existing = parseActions(rawText);
  const alreadyPresent = (block: string): boolean => {
    if (rawText.includes(block)) return true;
    const p = parseActions(block);
    if (p.reads.length === 1 && existing.reads.some((r) => r.rel === p.reads[0].rel && r.from === p.reads[0].from && r.to === p.reads[0].to)) return true;
    if (p.outlines.length === 1 && existing.outlines.includes(p.outlines[0])) return true;
    if (p.lists.length === 1 && existing.lists.includes(p.lists[0])) return true;
    if (p.sandboxes.length === 1 && existing.sandboxes.includes(p.sandboxes[0])) return true;
    if (p.renders.length === 1 && existing.renders.includes(p.renders[0])) return true;
    if (p.views.length === 1 && existing.views.includes(p.views[0])) return true;
    if (p.searches.length === 1 && existing.searches.includes(p.searches[0])) return true;
    if (p.files.length === 1 && existing.files.some((f) => f.rel === p.files[0].rel && f.content === p.files[0].content)) return true;
    if (p.patches.length === 1 && existing.patches.some((x) => x.rel === p.patches[0].rel && x.from === p.patches[0].from && x.to === p.patches[0].to && x.find === p.patches[0].find && x.content === p.patches[0].content)) return true;
    if (p.fileOps.length === 1 && existing.fileOps.some((x) => x.kind === p.fileOps[0].kind && x.from === p.fileOps[0].from && x.to === p.fileOps[0].to && !!x.replace === !!p.fileOps[0].replace)) return true;
    return false;
  };

  const blocks: string[] = [];
  const unmapped: string[] = [];
  const removeSpans: { start: number; end: number }[] = [];
  let recovered = 0;

  const pushBlock = (b: string) => {
    recovered++;
    if (!blocks.includes(b) && !alreadyPresent(b) && blocks.length < 16) blocks.push(b);
  };

  for (const span of outsideSpans) {
    const seg = rawText.slice(span.start, span.end);
    const low = seg.toLowerCase();
    let p = 0;
    while (p < seg.length) {
      const iTc = low.indexOf("<tool_call>", p);
      const iFn = low.indexOf("<function=", p);
      const iGemma = (() => {
        const r = /<\|tool[_▁]?call\|?>/gi;
        r.lastIndex = p;
        const m = r.exec(seg);
        return m ? m.index : -1;
      })();
      const candidates = [
        iTc >= 0 ? { kind: "tc" as const, at: iTc } : null,
        iFn >= 0 ? { kind: "fn" as const, at: iFn } : null,
        iGemma >= 0 ? { kind: "gemma" as const, at: iGemma } : null,
      ].filter((x): x is { kind: "tc" | "fn" | "gemma"; at: number } => x !== null);
      if (!candidates.length) break;
      candidates.sort((a, b) => a.at - b.at);
      const next = candidates[0];
      if (next.kind === "tc") {
        const close = low.indexOf("</tool_call>", next.at + 11);
        if (close === -1) { p = next.at + 11; continue; }
        const inner = seg.slice(next.at + 11, close);
        const endPos = close + 12;
        // Leave `<tool_call>\n```verb...\n```\n</tool_call>` (or `<tool_call><function=...>```...```</function></tool_call>`
        // without `<parameter=`) untouched for wrapper stripping & FOREIGN_TOOL_BESIDE_NOTE.
        if (/^[ \t]*`{3,}/m.test(inner) && !/<parameter=/i.test(inner) && !inner.trim().startsWith("{")) { p = endPos; continue; }
        const xmlCalls = parseXmlFunctions(inner);
        if (xmlCalls.length) {
          let allOk = true;
          for (const c of xmlCalls) {
            const r = toolCallToFence(c.name, JSON.stringify(c.args));
            if ("text" in r) pushBlock(r.text);
            else { unmapped.push(r.error); allOk = false; }
          }
          if (allOk) removeSpans.push({ start: span.start + next.at, end: span.start + endPos });
          p = endPos;
          continue;
        }
        const jc = parseJsonCall(inner);
        if (jc) {
          const r = toolCallToFence(jc.name, jc.argsJson);
          if ("text" in r) {
            pushBlock(r.text);
            removeSpans.push({ start: span.start + next.at, end: span.start + endPos });
          } else {
            unmapped.push(r.error);
          }
          p = endPos;
          continue;
        }
        // Empty wrapper `<tool_call></tool_call>` or unparseable body: leave for existing foreign-tool handling.
        p = endPos;
        continue;
      }
      if (next.kind === "fn") {
        const close = low.indexOf("</function>", next.at + 10);
        if (close === -1) { p = next.at + 10; continue; }
        const endPos = close + 11;
        const xmlCalls = parseXmlFunctions(seg.slice(next.at, endPos));
        if (xmlCalls.length === 1) {
          const r = toolCallToFence(xmlCalls[0].name, JSON.stringify(xmlCalls[0].args));
          if ("text" in r) {
            pushBlock(r.text);
            removeSpans.push({ start: span.start + next.at, end: span.start + endPos });
          } else {
            unmapped.push(r.error);
          }
        }
        p = endPos;
        continue;
      }
      // Gemma bar-token call: `<|tool_call>call:NAME...<tool_call|>`
      const closeMatch = /<tool[_▁]?call\|>/gi;
      closeMatch.lastIndex = next.at + 1;
      const cm = closeMatch.exec(seg);
      if (!cm) { p = next.at + 1; continue; }
      const endPos = cm.index + cm[0].length;
      const piece = seg.slice(next.at, endPos);
      const g = nativeLookCallsToText(piece);
      if (g.n > 0 && g.unmapped === 0) {
        for (const blk of g.text.split("\n```\n").map((s, idx, arr) => idx < arr.length - 1 ? s + "\n```" : s).filter(Boolean)) {
          pushBlock(blk);
        }
        removeSpans.push({ start: span.start + next.at, end: span.start + endPos });
      } else {
        const gm = /^<\|tool[_▁]?call\|?>\s*call:([A-Za-z_][A-Za-z0-9_]*)\s*(\{[\s\S]*\})\s*<tool[_▁]?call\|>$/i.exec(piece);
        if (gm) {
          const gemmaJson = parseGemmaObject(gm[2]);
          if (gemmaJson !== null) {
            const r = toolCallToFence(gm[1], gemmaJson);
            if ("text" in r) {
              pushBlock(r.text);
              removeSpans.push({ start: span.start + next.at, end: span.start + endPos });
            } else {
              unmapped.push(r.error);
            }
          }
        }
      }
      p = endPos;
    }
  }

  let stripped = rawText;
  if (removeSpans.length) {
    removeSpans.sort((a, b) => a.start - b.start);
    let out = "", cur = 0;
    for (const s of removeSpans) {
      if (s.start < cur) continue;
      out += rawText.slice(cur, s.start);
      cur = s.end;
    }
    out += rawText.slice(cur);
    stripped = out.replace(/\n{3,}/g, "\n\n").trim();
  }
  return {
    text: blocks.join("\n"),
    recovered,
    unmapped,
    stripped,
    remainingForeign: usedForeignToolSyntax(stripped),
  };
}

/** Next version: the look verbs whose fence opens in the MIDDLE of a line, after other words ("...I will render it.```render").
 *  A verb fence counts only when it opens its own line (v11.71), so these run nothing; this names them, so the reply can
 *  be told. Scanned on the masked text, as every verb is: a file the model writes may hold such a line. Each verb once,
 *  in the order met. PURE. */
export function gluedLookFences(rawText: string): string[] {
  const text = extractFileFences(rawText).masked;
  const re = /^[^\n]*[^`\s][ \t]*```(read|outline|list|search|sandbox|render)[ \t]*$/gim;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) { const v = m[1].toLowerCase(); if (!out.includes(v)) out.push(v); }
  return out;
}

export const FOREIGN_TOOL_NOTE =
  "[PROTOCOL: the reply used a native tool-call format (<tool_call> / <function=...>). "
  + "PROMPIT does not execute that syntax and NOTHING ran for it. Every PROMPIT action is a "
  + "fenced block — ```read, ```outline, ```search, ```patch:, ```file:, and the rest listed "
  + "in the protocol. Re-issue the action as a fenced block.]";

/** The same slip when fenced blocks in the SAME reply were read (v12.4): the
 *  tags did nothing, the blocks ran, and saying "nothing ran" sent a model
 *  looking for a fault that was not there. */
export const FOREIGN_TOOL_BESIDE_NOTE =
  "[PROTOCOL: the reply also used native tool-call tags (<tool_call> / <function=...>). "
  + "PROMPIT ignores those tags. The fenced blocks in this reply WERE read as usual, and "
  + "their results are above; only something you sent inside a tool-call and nowhere else "
  + "did not run. Leave the tags out and keep writing fenced blocks.]";

/**
 * Extract EVERY `file:` / `continue:` block, whatever its fence length, and
 * MASK their spans out of the text the other verb regexes will scan.
 *
 * Why this exists: a markdown file legitimately contains ``` fences of its own
 * (a design doc's examples). Two rules, by opening length:
 *
 *  - FOUR OR MORE backticks (v11.6): the block ends only at a bare fence of AT
 *    LEAST the opening length, so three-backtick lines inside are body. The
 *    unambiguous form; the protocol asks for it.
 *  - THREE backticks (v11.26): models keep writing three anyway — Orbit Putt
 *    and then Blockfall's DESIGN.md, chopped at its first inner ```js with the
 *    four-backtick line already in the protocol. So a three-backtick file
 *    block now NESTS: an inner fence line with a single-token info opens a
 *    level, a bare fence pops one, and the block closes when a bare fence
 *    arrives at depth zero. A fence with narration glued on stays a closer,
 *    as the chat reads it. An unbalanced inner fence swallows to the end of
 *    the reply, which reports as cut off and writes NOTHING: the lazy regex
 *    this replaces wrote the stub.
 *
 * The masking is a SECURITY requirement, not tidiness: the other verbs are
 * matched by regex over the whole text, so without masking, a ```run line
 * INSIDE a written document would execute. Before v11.26 only long spans
 * were masked, so a ```run in the leaked half of a three-backtick document
 * WOULD have run. Every extracted span is replaced with nothing before any
 * other verb is parsed.
 *
 * Only file: and continue: are extracted here — the verbs that carry
 * arbitrary file content — and, since v12.73, a ```<language>:<path> block
 * (labelledFileInfo), which carries the same. The chat's scanFences applies the
 * same two rules, so display and execution cannot disagree about where a file ends.
 */
/** Does an inner fence line open a nested level inside a three-backtick file
 *  block? A single token (js, json, run, read) or a file:/patch:/continue:
 *  header, whose argument may carry spaces. Shared wording with the chat's
 *  fenceInfo: anything else glued to a fence is narration on a closer. */
export function fenceNests(info: string): boolean {
  return info !== "" && (!/\s/.test(info) || /^(file:|patch:|continue:)/i.test(info));
}

/** A BARE ``` at depth zero inside a three-backtick file block is ambiguous
 *  by structure alone: the file's closer, or the opener of an unlabelled
 *  inner block (`\`\`\`\nnode test/core.js\n\`\`\``), and counting fences
 *  cannot tell them apart (both readings leave an odd number). The signal
 *  that can: an unlabelled block in a document is short and contiguous.
 *  So the bare fence at `at` OPENS an inner block when the next bare fence
 *  follows it with at least one line, no blank line and no labelled fence
 *  in between; otherwise it closes the file. A blank line inside such a
 *  block reads as the closer, which chops the file exactly as before this
 *  rule existed — no worse, and said here. Shared with the chat's
 *  scanFences so display and execution agree. */
export function bareFenceOpensInner(lines: string[], at: number): boolean {
  for (let k = at + 1; k < lines.length; k++) {
    // v12.75 (review g4 L13): `([^`\n]*?)\s*$` tried the trailing-space match from every length of the info, the square of
    // a long line's length. The info is taken whole and trimmed, which is what every caller did to it.
    const f = /^\s*(`{3,})([^`\n]*)$/.exec(lines[k]);
    if (f) return f[2].trim() === "" && k > at + 1;
    if (lines[k].trim() === "") return false;
  }
  return false;
}

/** A line that is plainly a relative file path and nothing else (v12.21): one
 *  token of path characters ending in an extension, not absolute, no `..`
 *  segment. What `file` with its path on the next line is accepted on. The
 *  chat's scanFences carries the same rule, and a test runs both copies. */
export function plainPathLine(line: string): boolean {
  const s = String(line ?? "").trim();
  return s.length > 0 && s.length <= 200 && /^[A-Za-z0-9_.\-\/\\]+$/.test(s) && /\.[A-Za-z0-9]{1,8}$/.test(s) &&
    !/^[\/\\]/.test(s) && !/(^|[\/\\])\.\.([\/\\]|$)/.test(s);
}

/** The path of a `file` block written with its path on the next line, when
 *  the fence at `i` is one PROMPIT writes (v12.21), or null: a bare ```file,
 *  a line under it that is plainly a path, and content under THAT. An empty
 *  block, or a fence straight after the path, is not taken: across the saved
 *  runs two replies sent ```file, cube_logic.js and a closing fence, which
 *  written would have emptied the run's main file. The chat's scanFences
 *  carries the same rule, and a test runs both. */
// The video fix map (F11): ```write_file, the native tool's name used as a fence's label, with the path on the line
// under it, is the same block: Gemma 4 26B wrote one in a real Pump run and it was dropped with no word.
// v12.101: and ```file: with nothing after its colon, the same block with the colon typed: written as nothing until
// then (an empty name is not a file), with no word to the model.
export function nextLineFileAt(lines: string[], i: number): string | null {
  if (!/^\s*`{3,}[ \t]*(?:file:?|write_file)[ \t]*$/i.test(lines[i] ?? "")) return null;
  const path = lines[i + 1], first = lines[i + 2];
  if (path === undefined || first === undefined || !plainPathLine(path)) return null;
  if (first.trim() === "" || /^\s*`{3,}/.test(first)) return null;
  return path.trim();
}

/** A plain relative path (or `path:from-to` / `path:N` whose path is plain), for a `patch` block written
 *  with its target on the line under the fence (same strictness as nextLineFileAt). PURE. */
export function nextLinePatchTarget(line: string): string | null {
  const s = String(line ?? "").trim();
  if (!s) return null;
  if (plainPathLine(s)) return s;
  const spec = parsePatchTarget(s);
  return spec && plainPathLine(spec.rel) ? s : null;
}

/** The target (`path` or `path:from-to`) of a bare ```` ```patch ```` / ```` ```patch: ```` block whose target
 *  was written on the line under the fence, when PROMPIT executes it, or null:
 *  - line `i` is a bare `patch` or `patch:` fence;
 *  - line `i + 1` satisfies `nextLinePatchTarget`;
 *  - the block closes before EOF (respecting fence length >= 4);
 *  - if ranged (`path:from-to`), the body is non-blank; if rangeless (`path`), the body is a valid quoted hunk
 *    (`parseHunk`). Shared rule with prompit_ui_chat.js so display and execution never drift. PURE. */
export function nextLinePatchAt(lines: string[], i: number): string | null {
  const fm = /^\s*(`{3,})[ \t]*patch:?[ \t]*$/i.exec(lines[i] ?? "");
  if (!fm) return null;
  const target = nextLinePatchTarget(lines[i + 1] ?? "");
  if (!target) return null;
  const first = lines[i + 2];
  if (first === undefined || /^\s*`{3,}/.test(first)) return null;
  const openLen = fm[1].length;
  const bodyLines: string[] = [];
  let closed = false;
  for (let k = i + 2; k < lines.length; k++) {
    const cf = /^\s*(`{3,})([^`\n]*)$/.exec(lines[k]);
    if (cf && (openLen >= 4 ? (cf[1].length >= openLen && cf[2].trim() === "") : cf[2].trim() === "")) {
      closed = true;
      break;
    }
    bodyLines.push(lines[k]);
  }
  if (!closed) return null;
  const body = bodyLines.join("\n");
  if (parsePatchTarget(target)) return body.trim() ? target : null;
  return parseHunk(body) ? target : null;
}

/** The words PROMPIT's verbs are read by (v12.73). Each verb's regex matches its word as the START of a fence's label
 *  (```runner is read as run), so none of them is ever a language label. A test reads the verb regexes in this file and
 *  fails on a word missing here. */
export const FENCE_VERB_WORDS = ["file", "continue", "patch", "image", "video", "video-info", "edit-video", "audio-info", "edit-audio", "record", "pdf-info", "pdf-read", "pdf-render", "html-to-pdf", "edit-pdf", "data-query", "archive-info", "doc-read", "image-info", "edit-image", "render-svg", "speech", "run", "read", "outline", "view", "tool", "list", "move", "copy", "delete", "skill", "search", "find", "check", "sandbox", "render", "transcribe", "speak", "meaning"];
/** v12.74: tags that OPEN a line outside every fence and are named after a PROMPIT verb (`<render index.html>`,
 *  `<read a.js>`): an action in a form PROMPIT does not read, so nothing ran from it. Gemma 4 26B wrote `<render
 *  index.html>` after each page of a Pump run on the Windows VM (27 October 2026) and a made-up result under it, as if
 *  the tag had run; in the 1,073 stored steps on that machine (19 distinct replies) and 685 on the PC it was that one
 *  reply, and nothing else matched (scratchpad v1274/scan-tags-1274.ts). The native tool-call tags are
 *  FOREIGN_TOOL_RE's, with their own note. Fenced bodies are left out as usedForeignToolSyntax leaves them: a file may
 *  hold anything. PURE: each tag as written (80 characters at most), at most three. */
const VERB_TAG_RE = new RegExp("^\\s*<(" + [...FENCE_VERB_WORDS, "write", "read_file", "write_file", "make_image", "make_video", "make_speech", "record_page", "video_info", "edit_video", "edit_image", "audio_info", "edit_audio"].join("|") + ")(?=[\\s:/>])[^>\\n]{0,200}>", "i");
export function inventedVerbTags(text: string): string[] {
  const out: string[] = [];
  for (const line of String(text ?? "").replace(/```[\s\S]*?(?:```|$)/g, "").split("\n")) {
    const m = VERB_TAG_RE.exec(line);
    if (m && out.length < 3) out.push(m[0].trim().slice(0, 80));
  }
  return out;
}

/** v12.74: what the model is told about those tags. Only `rendered` says a render happened: the pages PROMPIT's own
 *  render of this step reported on, null when this run renders nothing. A note that claimed a render that did not run
 *  would be the same lie it corrects. */
export function inventedTagNote(tags: string[], rendered: string[] | null): string {
  const one = tags.length === 1;
  const render = tags.some((t) => /^<render\b/i.test(t));
  return `[PROTOCOL: ${tags.join(", ")} ${one ? "is" : "are"} not a PROMPIT action. Nothing ran from ${one ? "it" : "them"}, and what is written under ${one ? "it" : "them"} is not a result. ` +
    (render
      ? (rendered === null ? "Rendering is not available in this run. "
        : rendered.length ? `PROMPIT renders a written .html page by itself, and did this step: ${rendered.join(", ")} (the report is above). `
        : "PROMPIT renders a .html page by itself after it is written; no page was rendered this step. ") +
        "To ask for a render, write ```render with the page's path on the next line, then close the fence.]"
      : "Every PROMPIT action is a fenced block, as the protocol lists them (```read, ```patch:, ```file:, and the rest).]");
}

/** Labels for what a block SHOWS (a diff, a program's output, a log), never a file's content. */
const SHOWN_LABEL_WORDS = ["diff", "udiff", "output", "console", "terminal", "stdout", "stderr", "log", "shell-session", "sh-session"];
const NOT_A_FILE_LABEL_RE = new RegExp("^(" + [...FENCE_VERB_WORDS, ...SHOWN_LABEL_WORDS].join("|") + ")", "i");

/** A fence labelled with a language and a path (v12.73), ```html:index.html, as `{ label, rel }`, or null. Models write
 *  it for a file, and until v12.73 it was neither written nor reported: no verb matched it, and the loose-action scan
 *  reads only unlabelled blocks. Measured: 37 transcripts on this machine, 1,143 steps, 5 such fences (Gemma 4 26B's
 *  ```html:index.html four times in one run, and one ```write:), every one a plain path; none in 705 Linux steps.
 *  Taken only when the label is one word of two or more characters (one letter and a colon is a Windows drive, as in
 *  C:x.txt) that no verb starts with and nothing it names is shown, and the rest is plainly a path (plainPathLine).
 *  Written as ```file:<path> would be, under the same guards, but ONLY as a new file:
 *  the write path holds one whose file is there (labelledHold), as it could be an excerpt. The chat's scanFences
 *  carries the same rule, and a test runs both. */
export function labelledFileInfo(info: string): { label: string; rel: string } | null {
  const m = /^([A-Za-z][A-Za-z0-9+#_-]{1,23}):(.+)$/.exec(String(info ?? "").trim());
  if (!m || NOT_A_FILE_LABEL_RE.test(m[1])) return null;
  const rel = m[2].trim();
  return plainPathLine(rel) ? { label: m[1], rel } : null;
}

/** A ```<language>: block with its path on the NEXT line (v12.101), as `{ label, rel }`, or null: the fence line is a
 *  language label and a colon with nothing after it, the line under it is plainly a path, and content is under THAT
 *  (never an empty block, never a fence next, nextLineFileAt's rules). Read by labelledFileInfo on the label and the
 *  path together, so the label and the path meet exactly the rules a ```html:index.html block meets, and it is the same
 *  block: written only as a new file. Measured on the Steam Deck's stored runs (7 November 2026): Gemma wrote a 98-line
 *  page as ```html: then index.html on the next line, and it was shown, not saved. The chat's scanFences carries the
 *  same rule. */
export function labelledNextLineAt(lines: string[], i: number): { label: string; rel: string } | null {
  const m = /^\s*`{3,}[ \t]*([A-Za-z][A-Za-z0-9+#_-]{1,23}):[ \t]*$/.exec(lines[i] ?? "");
  if (!m) return null;
  const path = lines[i + 1], first = lines[i + 2];
  if (path === undefined || first === undefined || !plainPathLine(path)) return null;
  if (first.trim() === "" || /^\s*`{3,}/.test(first)) return null;
  return labelledFileInfo(m[1] + ":" + path.trim());
}

export function extractFileFences(text: string): {
  masked: string;
  files: { rel: string; content: string }[];
  continues: { rel: string; content: string }[];
  /** `label` is set when the block was a ```<language>:<path> one (v12.73). */
  truncated: { rel: string; body: string; label?: string } | null;
  /** Files written with the path on the line under a bare ```file (v12.21). */
  nextLine: string[];
  /** ```<language>:<path> blocks (v12.73), apart from `files`: written only as a new file (labelledFileInfo). */
  labelled: { rel: string; content: string; label: string }[];
  /** Next version: where each block opens in `text`, as a line index, item for item with `files`, `continues` and
   *  `labelled`; `truncatedAt` the cut-off block's. `origin[k]` is the line of `text` that line k of `masked` came from. */
  fileAt: number[]; continueAt: number[]; labelledAt: number[]; truncatedAt: number | null; origin: number[];
  /** Next version: the cut-off block's verb, "continue" for a `continue:` block and "file" for every other (a labelled or
   *  next-line block included); null when nothing was cut. Pep reads it; nothing else does. */
  truncatedVerb: "file" | "continue" | null;
} {
  const files: { rel: string; content: string }[] = [];
  const continues: { rel: string; content: string }[] = [];
  const nextLine: string[] = [];
  const labelled: { rel: string; content: string; label: string }[] = [];
  let truncated: { rel: string; body: string; label?: string } | null = null;
  const fileAt: number[] = [], continueAt: number[] = [], labelledAt: number[] = [], origin: number[] = [];
  let truncatedAt: number | null = null;
  let truncatedVerb: "file" | "continue" | null = null;
  const lines = text.split("\n");
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    // v12.101: ```file: with nothing after its colon and a path under it is the next-line block below, not an empty name.
    const below0 = nextLineFileAt(lines, i);
    const open = below0 !== null ? null : /^\s*(`{3,})(file|continue):(.*)$/i.exec(lines[i]);
    // THE PATH ON THE NEXT LINE (v12.21): ```file alone on its fence line with a
    // line under it that is plainly a path is the block the model meant, and it
    // is written as ```file:<path> would be, under the same guards. Refused and
    // explained until v12.21, it was sent again unchanged: 29 times across the
    // saved runs and the before/after series, always a plain path, the same
    // file up to six times in one run. `patch` and `continue` are not taken this
    // way: the one next-line patch seen carried tool-call tags in its body.
    const below = open ? null : below0;
    const pathBelow = below !== null;
    // A LANGUAGE AND A PATH (v12.73): ```html:index.html, read by the same body rules as a file block and masked the same
    // way, so nothing inside it runs. Kept apart, because it is written only as a new file. v12.101: and ```html: with the
    // path on the next line (labelledNextLineAt), the same block.
    const tagBelow = open || pathBelow ? null : labelledNextLineAt(lines, i);
    const lf = open || pathBelow || tagBelow ? null : /^\s*`{3,}([^`\s]+)\s*$/.exec(lines[i]);
    const tag = tagBelow ?? (lf ? labelledFileInfo(lf[1]) : null);
    if (!open && !pathBelow && !tag) { keep.push(lines[i]); origin.push(i); continue; }
    const fenceLen = open ? open[1].length : /^\s*(`{3,})/.exec(lines[i])![1].length;
    const verb = open ? open[2].toLowerCase() : "file";
    const rel = open ? open[3].trim() : pathBelow ? below! : tag!.rel;
    const body: string[] = [];
    let closed = false;
    let depth = 0;
    let j = pathBelow || tagBelow ? i + 2 : i + 1;
    for (; j < lines.length; j++) {
      const f = /^\s*(`{3,})([^`\n]*)$/.exec(lines[j]);   // v12.75 (review g4 L13): the info whole, trimmed below; see bareFenceOpensInner
      if (!f) { body.push(lines[j]); continue; }
      const info = f[2].trim();
      if (fenceLen >= 4) {
        // Length rule: only a bare fence at least as long closes.
        if (info === "" && f[1].length >= fenceLen) { closed = true; break; }
        body.push(lines[j]);
        continue;
      }
      // Nesting rule for a three-backtick block.
      if (fenceNests(info)) { depth++; body.push(lines[j]); continue; }
      if (depth > 0) { depth--; body.push(lines[j]); continue; }
      if (info === "" && bareFenceOpensInner(lines, j)) { depth++; body.push(lines[j]); continue; }
      closed = true;
      // Narration glued to the closer is prose OUTSIDE the file; keep it
      // for the other parsers exactly as a bare closer would leave it.
      if (info !== "") { keep.push(info); origin.push(j); }
      break;
    }
    if (closed) {
      const content = body.join("\n");
      // An empty name is not a file; the old regex required one too.
      if (rel) {
        if (tag) { labelled.push({ rel, content, label: tag.label }); labelledAt.push(i); }
        else if (verb === "file") { files.push({ rel, content }); fileAt.push(i); } else { continues.push({ rel, content }); continueAt.push(i); }
      }
      if (pathBelow) nextLine.push(rel);
      i = j;                       // skip past the closer; span masked entirely
    } else {
      // Cut off mid-file (or an inner fence never balanced): nothing is
      // written, the body is offered back so the model can send the rest.
      truncated = { rel: rel || "(unnamed file)", body: body.join("\n"), ...(tag ? { label: tag.label } : {}) };
      truncatedAt = i;
      truncatedVerb = verb === "continue" ? "continue" : "file";
      i = lines.length;            // everything to the end belongs to the block
    }
  }
  return { masked: keep.join("\n"), files, continues, truncated, nextLine, labelled, fileAt, continueAt, labelledAt, truncatedAt, origin, truncatedVerb };
}

/** v12.85: whether a word or a path names a picture file, by its extension (PNG or not: a JPEG named is refused by the
 *  job with a reason, rather than read as prose). PURE. */
export function picturePathLike(s: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp|svg|tiff?|avif|heic)$/i.test(String(s ?? "").trim());
}

/** v12.85 (references and placing): the `key: value` lines at the very top of an image or video block's body, for the
 *  keys given (`ref:`, `place:`, `start:`, `end:`), and the rest of the body, which is the prompt. Only lines at the top
 *  count, before the first line that is not one (a blank line between them is passed over), and only a line whose value
 *  is a picture (directiveValue), so a description that opens "Start: aerial shot of the coast" stays a description
 *  (review, 31 October 2026). At most 12 lines are read as directives. PURE. */
export function mediaDirectives(body: string, keys: string[]): { lines: { key: string; value: string }[]; rest: string } {
  const all = body.split(/\r?\n/);
  const lines: { key: string; value: string }[] = [];
  const re = new RegExp("^[ \\t]*(" + keys.join("|") + ")[ \\t]*:[ \\t]*(\\S.*?)[ \\t]*$", "i");
  let i = 0;
  for (; i < all.length && lines.length < 12; i++) {
    if (!all[i].trim()) continue;
    const m = re.exec(all[i]);
    if (!m || !directiveValue(m[1].toLowerCase(), m[2])) break;
    lines.push({ key: m[1].toLowerCase(), value: m[2] });
  }
  return { lines, rest: all.slice(i).join("\n") };
}

/** Whether a `key: value` line is a directive rather than the prompt's first words: for `place:`, a value that names a
 *  picture in one of its words or opens with a path (a word holding "/"); for the rest, a value that is a picture path,
 *  or one word (a path with no extension, refused by the job with a reason). Prose has spaces and no picture name. PURE. */
export function directiveValue(key: string, value: string): boolean {
  const v = String(value ?? "").trim();
  if (!v) return false;
  const words = v.split(/\s+/);
  if (key === "place") return words.some(picturePathLike) || words[0].includes("/");
  return picturePathLike(v) || words.length === 1;
}

/** v12.85: a `place:` line's value, `<path> [where] [N%]`: the path runs to the first word that names a picture (so a
 *  path may hold spaces, as a block's own path may), else it is the first word; `where` is the words after it (as the
 *  model wrote them: the image job reads them, placeAnchor), and the width a share of the picture's as `N%`, or none for
 *  the picture's own size. Nothing is judged here. PURE. */
export function placeSpec(value: string): { rel: string; at: string; width: number | null } {
  const words = value.trim().split(/\s+/);
  const end = words.findIndex(picturePathLike);
  const rel = end >= 0 ? words.slice(0, end + 1).join(" ") : (words[0] ?? "");
  const restWords = words.slice(end >= 0 ? end + 1 : 1);
  let width: number | null = null;
  const at: string[] = [];
  for (const w of restWords) {
    const pct = /^(\d{1,3}(?:\.\d+)?)%$/.exec(w);
    if (pct && width === null) width = Math.round(Number(pct[1]));
    else at.push(w);
  }
  return { rel, at: at.join(" ") || "bottom-right", width };
}

/** Next version (Inkling 2 Mini, measured 2 December 2026): the read-type words a model writes as a bare call, the
 *  native tool's name with no fence. Only these: each one looks, none writes, moves, deletes or runs. */
const BARE_READ_WORDS = "read_file|read|list|outline|view";
const BARE_ALONE_RE = new RegExp("^[ \\t]*(" + BARE_READ_WORDS + ")[ \\t]*$");
const BARE_GLUED_RE = new RegExp("^(.*\\S\\s+[A-Za-z]{2,}[.!?])(" + BARE_READ_WORDS + ")[ \\t]*$");
const BARE_ONE_LINE_RE = new RegExp("^[ \\t]*(" + BARE_READ_WORDS + ")(?::[ \\t]*|[ \\t]+)(\\S+)[ \\t]*$");

/** The path of a bare read-type call, or null: ONE plain relative token of path characters (a line range after it for
 *  read and read_file), never absolute, never a drive or a `..` segment, and shaped like a path (a folder separator or
 *  an extension; for list a folder: `.`, or a path with a separator and no extension). Anything else is not a call at
 *  all, so it is never looked up and never charged as a reach: a sentence that happens to follow the word costs
 *  nothing. The read guards still judge every path taken. PURE. */
export function bareReadPath(verb: string, raw: string): string | null {
  let s = String(raw ?? "").trim(), range = "";
  if (verb === "read" || verb === "read_file") {
    const r = /^(.*?)(:\d{1,7}(?:-\d{1,7})?)$/.exec(s);
    if (r) { s = r[1]; range = r[2]; }
  }
  if (!s || s.length > 200 || !/^[A-Za-z0-9_.\-\/\\]+$/.test(s)) return null;
  if (/^[\/\\]/.test(s) || /(^|[\/\\])\.\.([\/\\]|$)/.test(s)) return null;
  // A list names a folder: a path ending in an extension is a file, and a line that reads `... sources.list` over one is
  // prose about files, not a call.
  if (verb === "list") return s === "." || (/[\/\\]/.test(s) && !/\.[A-Za-z0-9]{1,8}$/.test(s)) ? s : null;
  const shaped = /[\/\\]/.test(s) || /\.[A-Za-z0-9]{1,8}$/.test(s);
  return shaped ? s + range : null;
}

/** Bare read-type calls in `text` (the reply with its file blocks masked), as `{ verb, target, line }`, `line` the line
 *  the word is on. Three forms, lowercase only, on lines OUTSIDE every fenced block: the word alone on its line with the
 *  path on the next (`read_file` / `js/main.js:147-192`), the word glued to the end of a sentence with the path on the
 *  next (`...the ship file.list` / `.prompit_run/render`), and the word and its path on one line (`read_file js/a.js`,
 *  `read: js/a.js`). A fence opens a block as the chat reads it, a glued ```patch: opener too, and a block left open runs
 *  to the end: inside one nothing is taken. At most 8. PURE. */
export function bareReadCalls(text: string): { verb: "read" | "list" | "outline" | "view"; target: string; line: number }[] {
  const out: { verb: "read" | "list" | "outline" | "view"; target: string; line: number }[] = [];
  const lines = String(text ?? "").split("\n");
  const verbOf = (w: string) => (w === "read_file" ? "read" : w) as "read" | "list" | "outline" | "view";
  let open = 0;                          // the opening fence's length while inside a block, else 0
  for (let k = 0; k < lines.length && out.length < 8; k++) {
    const ln = lines[k].replace(/\r$/, "");
    const f = /^[ \t]*(`{3,})(.*)$/.exec(ln);
    if (open) {
      // A bare fence at least as long closes; in a three-backtick block, narration glued to a fence closes it too (the
      // chat's rule). A labelled fence keeps a block open: fewer lines read as prose, never more.
      if (f && ((f[2].trim() === "" && f[1].length >= open) || (open === 3 && /\s/.test(f[2].trim())))) open = 0;
      continue;
    }
    if (f) { open = f[1].length; continue; }
    if (/[^`\s][ \t]*```patch:[^\n`]+$/.test(ln)) { open = 3; continue; }
    const take = (w: string, raw: string): boolean => {
      const t = bareReadPath(w, raw);
      if (t !== null) out.push({ verb: verbOf(w), target: t, line: k });
      return t !== null;
    };
    const next = lines[k + 1];
    const nextOk = next !== undefined && !/^[ \t]*`{3}/.test(next);
    const alone = BARE_ALONE_RE.exec(ln) ?? BARE_GLUED_RE.exec(ln);
    if (alone) {
      const w = alone.length === 2 ? alone[1] : alone[2];
      if (nextOk && take(w, next)) k++;
      continue;
    }
    const one = BARE_ONE_LINE_RE.exec(ln);
    if (one) take(one[1], one[2]);
  }
  return out;
}

export function parseActions(rawText: string): ActionPlan {
  // File/continue blocks come out FIRST, and every other verb below scans the
  // MASKED text — see extractFileFences for why that is load-bearing.
  const longs = extractFileFences(rawText);
  const text = longs.masked;
  const files: { rel: string; content: string }[] = [...longs.files];
  const continues: { rel: string; content: string }[] = [...longs.continues];
  const labelledFiles: { rel: string; content: string; label: string }[] = [...longs.labelled];
  const patches: PatchRequest[] = []; const badPatches: string[] = []; const badPatchKinds: BadPatchKind[] = [];
  const searches: string[] = []; const searchOpts: Record<number, { glob?: string; regex?: true }> = {}; const finds: string[] = [];
  const runs: string[] = []; const reads: ReadRequest[] = []; const checks: string[] = [];
  const outlines: string[] = [];
  const skillReqs: string[] = [];
  const lists: string[] = [];
  const fileOps: FileOpRequest[] = []; const badFileOps: string[] = [];
  // Next version: where each item's block opens in the RAW reply, as a line index (PlanAt). The scans below read the
  // masked text, so a match's offset is turned into its masked line and that line into the raw one it came from.
  const at: PlanAt = {
    files: [...longs.fileAt], continues: [...longs.continueAt], labelledFiles: [...longs.labelledAt], patches: [], badPatches: [],
    searches: [], finds: [], meanings: [], runs: [], reads: [], checks: [], outlines: [], views: [], renders: [], images: [], badImages: [],
    videos: [], badVideos: [], records: [], badRecords: [], pdfs: [], badPdfs: [], inspects: [], badInspects: [], svgs: [], badSvgs: [], imageEdits: [], badImageEdits: [], audioInfos: [], badAudioInfos: [], audioEdits: [], badAudioEdits: [], videoInfos: [], badVideoInfos: [], videoEdits: [], badVideoEdits: [], transcribes: [], speaks: [], speech: [], badSpeech: [], tools: [], skills: [], lists: [], fileOps: [], badFileOps: [], sandboxes: [], rejectedRuns: [],
  };
  const lineStarts: number[] = [0];
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) lineStarts.push(k + 1);
  const lineOf = (idx: number): number => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return longs.origin[lo] ?? -1;
  };
  let m: RegExpExecArray | null;
  // `file:` and `continue:` were both extracted above, every fence length.
  // `continue:` is deliberately a SEPARATE verb rather than a flag on
  // `file:`: a model that sends `file:` is always claiming to send the whole
  // thing, and quietly appending to that would be the one way to write a
  // file the operator never saw in full.
  // Every verb's fence must OPEN its line (v11.71), with nothing after the
  // info but the line's end: exactly the chat view's rule for a fence line.
  // A mid-sentence mention ("re-run via ```sandbox test_logic.js```") used
  // to match here, take the NEXT line of prose as its path, and cost the run
  // a containment strike when that path was refused — while the chat showed
  // it as prose. Display and execution must agree about what is an action.
  const runRe = /^[ \t]*`{3,}run[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = runRe.exec(text)) !== null) { const c = m[1].trim(); if (c) { runs.push(c); at.runs.push(lineOf(m.index)); } }
  // The protocol says ONE command per block. Enforce it: a multi-line block
  // renders past the fold of the confirmation dialog, so an operator could
  // approve `npm test` while a second line further down does something else.
  const rejectedRuns = runs.filter((c) => /[\r\n]/.test(c));
  at.rejectedRuns = at.runs.filter((_, k) => /[\r\n]/.test(runs[k]));
  const singleLineRuns = runs.filter((c) => !/[\r\n]/.test(c));
  at.runs = at.runs.filter((_, k) => !/[\r\n]/.test(runs[k]));
  runs.length = 0;
  runs.push(...singleLineRuns);
  // One path per line (v12.5), as `outline` and `view` always took them. A
  // three-line read block was one path holding two newlines, refused as a
  // control character and counted as a boundary reach: the third strike that
  // stopped Qwen 3.5 9B's test 1.9.1 run. The per-step read cap still holds.
  // v12.102: the code a model writes AFTER the path, what it expects the file to say, is not a read request. The first line is
  // always a path, as before; a later line that readLineIsCode calls code is not looked up, so never refused and never charged,
  // and the model is told once per block. Every line holding a reach marker still goes to the guard and still counts.
  const codeInRead: string[] = [];
  const readRe = /^[ \t]*`{3,}read[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = readRe.exec(text)) !== null) {
    let first = "", code = 0;
    for (const l of m[1].split("\n")) {
      const c = l.trim();
      if (!c) continue;
      if (first && readLineIsCode(c)) { code++; continue; }
      if (!first) first = c;
      reads.push(parseReadTarget(c)); at.reads.push(lineOf(m.index));
    }
    if (code) codeInRead.push(readCodeNote(first, code));
  }
  // `outline` — one path per line, and deliberately NO range syntax: the whole
  // point of asking is that you do not yet know which range you want.
  const outlineRe = /^[ \t]*`{3,}outline[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = outlineRe.exec(text)) !== null) {
    for (const l of m[1].split("\n")) { const c = l.trim(); if (c) { outlines.push(c); at.outlines.push(lineOf(m.index)); } }
  }
  // `view` — one image path per line. Parsed like outline; the loop core
  // takes the first and tells the model about the rest.
  const views: string[] = [];
  const viewRe = /^[ \t]*`{3,}view[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = viewRe.exec(text)) !== null) {
    for (const l of m[1].split("\n")) { const c = l.trim(); if (c) { views.push(c); at.views.push(lineOf(m.index)); } }
  }
  // `transcribe` (AUD) — one audio path per line, parsed like view; the loop core takes the first and tells the model
  // about the rest.
  const transcribes: string[] = [];
  const transcribeRe = /^[ \t]*`{3,}transcribe[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = transcribeRe.exec(text)) !== null) {
    for (const l of m[1].split("\n")) { const c = l.trim(); if (c) { transcribes.push(c); at.transcribes.push(lineOf(m.index)); } }
  }
  // `speak` (AUD) — one text path per line, parsed like transcribe; the loop core takes the first and tells the model
  // about the rest.
  const speaks: string[] = [];
  const speakRe = /^[ \t]*`{3,}speak[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = speakRe.exec(text)) !== null) {
    for (const l of m[1].split("\n")) { const c = l.trim(); if (c) { speaks.push(c); at.speaks.push(lineOf(m.index)); } }
  }
  // `tool` — the first line is the name, the rest the arguments (v11.22).
  const toolReqs: { name: string; args: string }[] = [];
  const toolRe = /^[ \t]*`{3,}tool[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = toolRe.exec(text)) !== null) {
    const body = m[1].replace(/\n$/, "");
    const nl = body.indexOf("\n");
    const name = (nl === -1 ? body : body.slice(0, nl)).trim();
    if (name) { toolReqs.push({ name, args: nl === -1 ? "" : body.slice(nl + 1) }); at.tools.push(lineOf(m.index)); }
  }
  // `list` — one folder per line. The project root is "." or an empty body.
  const listRe = /^[ \t]*`{3,}list[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = listRe.exec(text)) !== null) {
    const body = m[1].trim();
    if (!body) { lists.push("."); at.lists.push(lineOf(m.index)); continue; }
    for (const l of body.split("\n")) { const c = l.trim(); if (c) { lists.push(c); at.lists.push(lineOf(m.index)); } }
  }
  // `move` / `copy` — two paths, from then to, one per line. Args in the BODY
  // rather than the info string: `file:` and `patch:` put the path there
  // because there is exactly one and it is the thing being written, which is
  // not true here. Two lines is also the form a small model gets right.
  for (const kind of ["move", "copy"] as const) {
    const re = new RegExp("^[ \\t]*`{3,}" + kind + "([^`\\n]*)\\n([\\s\\S]*?)```", "gm");
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(text)) !== null) {
      // ```move replace``` / ```copy replace``` overwrite an existing
      // destination ON PURPOSE — one audited act, under every guard a write
      // has, instead of the delete-then-move pair the old refusal taught.
      const replace = /\breplace\b/i.test(mm[1]);
      const lines = mm[2].split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2) { fileOps.push({ kind, from: lines[0], to: lines[1], ...(replace ? { replace: true } : {}) }); at.fileOps.push(lineOf(mm.index)); }
      else { badFileOps.push(kind + ": " + (mm[2].trim().slice(0, 80) || "(empty)")); at.badFileOps.push(lineOf(mm.index)); }
    }
  }
  const delRe = /^[ \t]*`{3,}delete[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = delRe.exec(text)) !== null) {
    const lines = m[1].split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length) for (const l of lines) { fileOps.push({ kind: "delete", from: l, to: "" }); at.fileOps.push(lineOf(m.index)); }
    else { badFileOps.push("delete: (empty)"); at.badFileOps.push(lineOf(m.index)); }
  }
  // `skill` — one saved instruction block by name.
  const skillRe = /^[ \t]*`{3,}skill[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = skillRe.exec(text)) !== null) {
    for (const l of m[1].split("\n")) { const c = l.trim(); if (c) { skillReqs.push(c); at.skills.push(lineOf(m.index)); } }
  }
  // Bare read-type calls (bareReadCalls): into the same lists a fenced block fills, so the read wall, the per-step caps
  // and every guard judge them as they judge one. After the fenced ones: those are what the protocol asks for.
  for (const b of bareReadCalls(text)) {
    const bl = longs.origin[b.line] ?? -1;
    if (b.verb === "read") { reads.push(parseReadTarget(b.target)); at.reads.push(bl); }
    else if (b.verb === "list") { lists.push(b.target); at.lists.push(bl); }
    else if (b.verb === "outline") { outlines.push(b.target); at.outlines.push(bl); }
    else { views.push(b.target); at.views.push(bl); }
  }
  // `patch:<path>:<from>-<to>` — replace those lines, keep the rest.
  // Next version (Inkling 2 Mini, measured 2 December 2026): two more openers, each taken ONLY over a quoted hunk, the
  // shape parseHunk reads, so prose that merely names a patch can never write a line or draw a refusal:
  //  - GLUED after prose on its line ("...before the module.```patch:index.html"), three backticks, for `patch:` alone.
  //    The masked text is scanned, as for every verb, so a glued opener inside a file the model writes never runs.
  //  - LEFT OPEN at the very end of the reply (no closing fence, nothing after the hunk's >>>> but blank lines and
  //    words parseHunk ignores). A reply cut off inside the hunk has no >>>> and still runs nothing.
  // The chat's scanFences reads both the same way (gluedPatchAt, and its end-of-reply rule).
  const maskedLinesForPatch = text.split("\n");
  const patchRe = /^(?:[ \t]*|([^\n]*[^`\s])[ \t]*)(`{3,})patch:([^\n`]+)\n([\s\S]*?)(```|(?![\s\S]))/gm;
  while ((m = patchRe.exec(text)) !== null) {
    const glued = m[1] !== undefined, unclosed = m[5] === "";
    // A closer that is itself a glued opener ("...```patch:b.js") ends this block AND opens the next one, which the scan
    // would otherwise step past: it resumes at the start of that line.
    if (m[5] === "```" && text.startsWith("patch:", m.index + m[0].length)) patchRe.lastIndex = text.lastIndexOf("\n", m.index + m[0].length - 1) + 1;
    if (glued && m[2].length !== 3) continue;
    const header = m[3];
    if (!glued && !header.trim()) {
      const mLine = text.slice(0, m.index).split("\n").length - 1;
      if (nextLinePatchAt(maskedLinesForPatch, mLine) !== null) continue;
    }
    let body = m[4];
    if ((glued || unclosed) && !parseHunk(body)) continue;       // never a fragment, never a refusal for prose
    // v12.75 (review): opened with four or more backticks, a patch ends only at a bare fence at least as long, the rule a
    // file block keeps. The first ``` inside it used to end it, and the fragment before that was written over the range.
    if (m[2].length >= 4) {
      const bodyAt = m.index + m[0].length - m[5].length - m[4].length;
      const closer = new RegExp("^[ \\t]*`{" + m[2].length + ",}[ \\t]*$", "m").exec(text.slice(bodyAt));
      if (!closer) { patchRe.lastIndex = text.length; continue; }      // never closed: no patch, never a fragment
      body = text.slice(bodyAt, bodyAt + closer.index);
      patchRe.lastIndex = bodyAt + closer.index + closer[0].length;
    }
    const spec = parsePatchTarget(header.trim());
    // A RANGED header over a QUOTED hunk (v12.5) is a text patch, the range
    // only picking among repeats of the quoted text. It was refused (v11.79)
    // because written as lines the markers would land in the file; it is never
    // written as lines now. 62 of these were refused across the stored runs,
    // and 23 more in Qwen 3.5 9B's test 1.9.1 on v12.4.
    if (spec) {
      const h = parseHunk(body);
      if (h) { patches.push({ rel: spec.rel, from: 0, to: 0, content: h.replace, find: h.find, hunk: body, within: { from: spec.from, to: spec.to } }); at.patches.push(lineOf(m.index)); continue; }
    }
    // The trailing newline before the fence is the fence's, not the content's —
    // same rule as `file:` blocks, or every patch would grow the file by a line.
    if (spec) { patches.push({ ...spec, content: body.replace(/\n$/, "") }); at.patches.push(lineOf(m.index)); continue; }
    // No line range: a TEXT patch when the body is a hunk, a refusal otherwise.
    const hunk = parseHunk(body);
    const rel = header.trim();
    if (hunk && rel && !/[\s:]$/.test(rel)) { patches.push({ rel, from: 0, to: 0, content: hunk.replace, find: hunk.find, hunk: body }); at.patches.push(lineOf(m.index)); }
    else { badPatches.push(rel); badPatchKinds.push(badPatchKind(body, !!hunk)); at.badPatches.push(lineOf(m.index)); }
  }
  // Bare ```patch / ```patch: with a plain path (or path:from-to) on the NEXT line (same family as v12.21's
  // nextLineFileAt), scanned on the masked text so examples inside a file: block never run.
  {
    const maskedLines = text.split("\n");
    const extra: { p: PatchRequest; at: number }[] = [];
    for (let i = 0; i < maskedLines.length; i++) {
      const target = nextLinePatchAt(maskedLines, i);
      if (!target) continue;
      const fm = /^\s*(`{3,})[ \t]*patch:?[ \t]*$/i.exec(maskedLines[i])!;
      const openLen = fm[1].length;
      const bodyLines: string[] = [];
      let end = i + 2;
      for (let k = i + 2; k < maskedLines.length; k++) {
        const cf = /^\s*(`{3,})([^`\n]*)$/.exec(maskedLines[k]);
        if (cf && (openLen >= 4 ? (cf[1].length >= openLen && cf[2].trim() === "") : cf[2].trim() === "")) { end = k; break; }
        bodyLines.push(maskedLines[k]);
      }
      const body = bodyLines.join("\n");
      const rawAt = longs.origin[i] ?? -1;
      const spec = parsePatchTarget(target);
      if (spec) {
        const h = parseHunk(body);
        if (h) extra.push({ p: { rel: spec.rel, from: 0, to: 0, content: h.replace, find: h.find, hunk: body, within: { from: spec.from, to: spec.to } }, at: rawAt });
        else extra.push({ p: { ...spec, content: body.replace(/\n$/, "") }, at: rawAt });
      } else {
        const h = parseHunk(body);
        if (h) extra.push({ p: { rel: target, from: 0, to: 0, content: h.replace, find: h.find, hunk: body }, at: rawAt });
      }
      i = end;
    }
    if (extra.length) {
      const merged = patches.map((p, k) => ({ p, at: at.patches[k] })).concat(extra).sort((a, b) => a.at - b.at);
      patches.length = 0; at.patches.length = 0;
      for (const item of merged) { patches.push(item.p); at.patches.push(item.at); }
    }
  }
  // T3 (the media plan's Wave 3): ```search:<glob> looks only in the files the glob names; a body whose first line is
  // `regex: <pattern>` searches by that pattern (one line). Anything else is the literal search it always was.
  const searchRe = /^[ \t]*`{3,}search(?::([^`\n]*))?[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = searchRe.exec(text)) !== null) {
    const c = m[2].trim();
    if (!c) continue;
    const glob = (m[1] ?? "").trim();
    const rx = /^regex:[ \t]*(.*)$/i.exec(c.split("\n")[0]);
    const o: { glob?: string; regex?: true } = { ...(glob ? { glob } : {}), ...(rx ? { regex: true as const } : {}) };
    if (glob || rx) searchOpts[searches.length] = o;
    searches.push(rx ? rx[1].trim() : c); at.searches.push(lineOf(m.index));
  }
  // `find` (T3): one glob, the block's first line; the project's paths that match it.
  const findRe = /^[ \t]*`{3,}find[^`\n]*\n([\s\S]*?)```/gm;   // words after the verb, as every look verb takes them
  while ((m = findRe.exec(text)) !== null) { const c = (m[1].split("\n").find((l) => l.trim()) ?? "").trim(); if (c) { finds.push(c); at.finds.push(lineOf(m.index)); } }
  // `meaning` (EMB): the question is the body; ```meaning:<n> asks for n passages.
  const meanings: { text: string; k: number | null }[] = [];
  const meaningRe = /^[ \t]*`{3,}meaning(?::(\d{1,3}))?[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = meaningRe.exec(text)) !== null) { const c = m[2].trim(); if (c) { meanings.push({ text: c, k: m[1] ? Number(m[1]) : null }); at.meanings.push(lineOf(m.index)); } }
  const checkRe = /^[ \t]*`{3,}check[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = checkRe.exec(text)) !== null) { const c = m[1].trim(); if (c) { checks.push(c); at.checks.push(lineOf(m.index)); } }
  const sandboxes: string[] = [];
  const sandRe = /^[ \t]*`{3,}sandbox[^`\n]*\n([\s\S]*?)```/gm;
  // One path per block, and only the first line of it: a block holding a whole
  // script is a misunderstanding of the action, not a script to run.
  // v12.5: a script INVOCATION is run as its script, through the same sandbox
  // and the same guards (the flags are the sandbox's own, never the model's);
  // a line of CODE is refused with the form that works, before the path guard
  // can mistake it for a reach.
  const mappedRuns: { verb: "run" | "sandbox"; said: string; script: string }[] = [];
  const codeInSandbox: string[] = [];
  while ((m = sandRe.exec(text)) !== null) {
    const c = m[1].trim().split(/[\r\n]/)[0].trim();
    if (!c) continue;
    const script = scriptInvocation(c, false);
    if (script) { mappedRuns.push({ verb: "sandbox", said: c, script }); sandboxes.push(script); at.sandboxes.push(lineOf(m.index)); continue; }
    if (looksLikeCode(c)) {
      codeInSandbox.push(`sandbox ${c.slice(0, 80)}: sandbox runs a FILE, and this is a line of code. Write the code into a script file first (a file: block, such as test_logic.js), then run that file with a sandbox block.`);
      continue;
    }
    sandboxes.push(c); at.sandboxes.push(lineOf(m.index));
  }
  // A `run` block has no shell behind it, but ONE script invocation, or a bare
  // script path, is what `sandbox` does: run as that. Anything else in a run
  // block (a pipe, a second command, npm) stays refused.
  {
    const keep: string[] = [], keepAt: number[] = [];
    runs.forEach((c, k) => {
      const script = scriptInvocation(c, true);
      if (script) { mappedRuns.push({ verb: "run", said: c, script }); sandboxes.push(script); at.sandboxes.push(at.runs[k]); }
      else { keep.push(c); keepAt.push(at.runs[k]); }
    });
    runs.length = 0;
    runs.push(...keep);
    at.runs = keepAt;
  }
  // `render` (v11.28): one page per block, the first line, like sandbox.
  const renders: string[] = [];
  /** T5: each render's later lines, beside it until the slip check below has kept or dropped it. */
  const renderStepsAll: string[] = [];
  // (Not `render-svg:`, the media plan's 3D verb, which has its own parse below.)
  const renderRe = /^[ \t]*`{3,}render(?!-svg)[^`\n]*\n([\s\S]*?)```/gm;
  while ((m = renderRe.exec(text)) !== null) {
    const lines = m[1].trim().split(/\r?\n/);
    const c = lines[0].trim();
    if (c) { renders.push(c); renderStepsAll.push(lines.slice(1).join("\n").trim()); at.renders.push(lineOf(m.index)); }
  }
  // `image:<path> [WxH]` (v12.72): the path and an optional size on the fence line, the prompt in the body. A size is
  // only the LAST token and only in its own shape, so a path with a space in it still reads as the path. A size in
  // brackets ("[512x512]", "(512x512)", "<512x512>") is read as the size: Gemma 26B wrote the brackets of a "[WxH]" it
  // was taught (measured, v12.72), and its picture was refused for a name with the size in it.
  const images: ActionPlan["images"] = [];
  const badImages: string[] = [];
  const imageRe = /^[ \t]*`{3,}image:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = imageRe.exec(text)) !== null) {
    const head = m[1].trim();
    const sz = /^(.*\S)\s+[[(<]?(\d{3,4}\s*[x×*]\s*\d{3,4})[\])>]?$/i.exec(head);
    const rel = (sz ? sz[1] : head).trim();
    // v12.85: `ref:` and `place:` lines at the top of the body; the rest is the prompt.
    const d = mediaDirectives(m[2].replace(/\n$/, ""), ["ref", "reference", "place"]);
    const refs = d.lines.filter((x) => x.key === "ref" || x.key === "reference").map((x) => x.value);
    const places = d.lines.filter((x) => x.key === "place").map((x) => placeSpec(x.value));
    if (rel) { images.push({ rel, size: sz ? sz[2].replace(/\s+/g, "") : null, prompt: d.rest.trim(), ...(refs.length ? { refs } : {}), ...(places.length ? { places } : {}) }); at.images.push(lineOf(m.index)); }
    else { badImages.push("image: (no path on the fence line)"); at.badImages.push(lineOf(m.index)); }
  }
  // `video:<path> [WxH] [Ns]` (v12.85): as an image block, with a length. The size and the length are each only a LAST
  // token in its own shape, in either order, so a path with a space in it still reads as the path; brackets as above.
  const videos: ActionPlan["videos"] = [];
  const badVideos: string[] = [];
  const videoRe = /^[ \t]*`{3,}video:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = videoRe.exec(text)) !== null) {
    let head = m[1].trim(), size: string | null = null, seconds: number | null = null;
    for (let i = 0; i < 2; i++) {
      const sz: RegExpExecArray | null = size === null ? /^(.*\S)\s+[[(<]?(\d{3,4}\s*[x×*]\s*\d{3,4})[\])>]?$/i.exec(head) : null;
      if (sz) { size = sz[2].replace(/\s+/g, ""); head = sz[1].trim(); continue; }
      const sec: RegExpExecArray | null = seconds === null ? /^(.*\S)\s+[[(<]?(\d{1,3}(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)[\])>]?$/i.exec(head) : null;
      if (sec) { seconds = Number(sec[2]); head = sec[1].trim(); continue; }
      break;
    }
    // v12.85: `start:` and `end:` lines at the top of the body; the rest is the prompt.
    const d = mediaDirectives(m[2].replace(/\n$/, ""), ["start", "end"]);
    const start = d.lines.find((x) => x.key === "start")?.value ?? null, end = d.lines.find((x) => x.key === "end")?.value ?? null;
    if (head) { videos.push({ rel: head, size, seconds, prompt: d.rest.trim(), ...(start ? { start } : {}), ...(end ? { end } : {}) }); at.videos.push(lineOf(m.index)); }
    else { badVideos.push("video: (no path on the fence line)"); at.badVideos.push(lineOf(m.index)); }
  }
  // `record:<path> [WxH] [Ns]` (next version, "Pump: Record a page as a video"): read as a video block's fence line (the
  // size and the length each only a LAST token in its own shape), and `key: value` lines in the body. A body line that is
  // none of them, or a key given twice, is kept as `stray` and refused by name.
  const records: ActionPlan["records"] = [];
  const badRecords: string[] = [];
  const recordRe = /^[ \t]*`{3,}record:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = recordRe.exec(text)) !== null) {
    let head = m[1].trim(), size: string | null = null, seconds: number | null = null;
    for (let i = 0; i < 2; i++) {
      const sz: RegExpExecArray | null = size === null ? /^(.*\S)\s+[[(<]?(\d{3,4}\s*[x×*]\s*\d{3,4})[\])>]?$/i.exec(head) : null;
      if (sz) { size = sz[2].replace(/\s+/g, ""); head = sz[1].trim(); continue; }
      const sec: RegExpExecArray | null = seconds === null ? /^(.*\S)\s+[[(<]?(\d{1,3}(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)[\])>]?$/i.exec(head) : null;
      if (sec) { seconds = Number(sec[2]); head = sec[1].trim(); continue; }
      break;
    }
    const got: RecordRequest = { rel: head, size, seconds, page: null, sound: null, fps: null, at: null };
    for (const line of m[2].split(/\r?\n/)) {
      if (!line.trim()) continue;
      const kv = /^[ \t]*(page|sound|fps|at)[ \t]*:[ \t]*(\S.*?)[ \t]*$/i.exec(line);
      const key = kv ? kv[1].toLowerCase() as "page" | "sound" | "fps" | "at" : null;
      if (!kv || !key || got[key] !== null) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
      got[key] = kv[2];
    }
    if (head) { records.push(got); at.records.push(lineOf(m.index)); }
    else { badRecords.push("record: (no path on the fence line)"); at.badRecords.push(lineOf(m.index)); }
  }
  // `pdf-info:<a.pdf>`, `pdf-read:<a.pdf>`, `pdf-render:<out.png>` (the media plan's Wave 2): the path on the fence line,
  // `key: value` lines in the body (or none), the fence closed on a line below it as every verb's is (the chat draws a
  // fence that closes on its own line as prose). A body line that is none of them, or a key given twice, is kept as
  // `stray` and refused by name.
  const pdfs: ActionPlan["pdfs"] = [];
  const badPdfs: string[] = [];
  // `html-to-pdf:<out.pdf>` with a `src:` line (a page of the project) is the same family: verb "print".
  // `edit-pdf:<out.pdf>` (verb "edit") takes src: and pages: once, and merge:, rotate:, stamp:, overlay:, redact: as often
  // as they are given, in order (kept in `edits`).
  const pdfRe = /^[ \t]*`{3,}(?:pdf-(info|read|render)|(html-to-pdf)|(edit-pdf)):([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = pdfRe.exec(text)) !== null) {
    const verb = (m[2] ? "print" : m[3] ? "edit" : m[1]) as PdfRequest["verb"], head = m[4].trim();
    const got: PdfRequest = { verb, rel: head, src: null, pages: null, page: null, grid: null, dpi: null, ...(verb === "edit" ? { edits: [] } : {}) };
    for (const line of m[5].split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (verb === "edit") {
        const ev = /^[ \t]*(merge|rotate|stamp|overlay|redact)[ \t]*:[ \t]*(\S.*?)[ \t]*$/i.exec(line);
        if (ev) { got.edits!.push([ev[1].toLowerCase(), ev[2]]); continue; }
      }
      const kv = /^[ \t]*(src|pages|page|grid|dpi)[ \t]*:[ \t]*(\S.*?)[ \t]*$/i.exec(line);
      const key = kv ? kv[1].toLowerCase() as "src" | "pages" | "page" | "grid" | "dpi" : null;
      if (!kv || !key || got[key] !== null) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
      got[key] = kv[2];
    }
    if (head) { pdfs.push(got); at.pdfs.push(lineOf(m.index)); }
    else { badPdfs.push(`${pdfVerbWord(verb)}: (no path on the fence line)`); at.badPdfs.push(lineOf(m.index)); }
  }
  // `data-query:<file>` and `archive-info:<archive>` (the media plan's Wave 3, 3E): the path on the fence line, the body's
  // lines kept as written and judged where the block runs (prompit_inspect.ts), the fence closed on a line below it.
  const inspects: InspectRequest[] = [];
  const badInspects: string[] = [];
  const inspectRe = /^[ \t]*`{3,}(data-query|archive-info|doc-read|image-info):([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = inspectRe.exec(text)) !== null) {
    const head = m[2].trim();
    if (head) { inspects.push({ verb: m[1] === "data-query" ? "data" : m[1] === "archive-info" ? "archive" : m[1] === "image-info" ? "image" : "doc", rel: head, body: m[3] }); at.inspects.push(lineOf(m.index)); }
    else { badInspects.push(`${m[1]}: (no path on the fence line)`); at.badInspects.push(lineOf(m.index)); }
  }
  // `render-svg:<out.png|out.pdf>` (the media plan's Wave 3, 3D): the file to write on the fence line, as pdf-render's;
  // the body's lines (src:, width:) kept as written and judged where the block runs (prompit_svgrender.ts).
  const svgs: SvgRequest[] = [];
  const badSvgs: string[] = [];
  const svgRe = /^[ \t]*`{3,}render-svg:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = svgRe.exec(text)) !== null) {
    const head = m[1].trim();
    if (head) { svgs.push({ rel: head, body: m[2] }); at.svgs.push(lineOf(m.index)); }
    else { badSvgs.push("render-svg: (no path on the fence line)"); at.badSvgs.push(lineOf(m.index)); }
  }
  // `edit-image:<out.png|jpg|webp>` (the media plan's Wave 3, 3B part 2): judged where it runs (prompit_imageedit.ts).
  const imageEdits: ImageEditRequest[] = [];
  const badImageEdits: string[] = [];
  const imageEditRe = /^[ \t]*`{3,}edit-image:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = imageEditRe.exec(text)) !== null) {
    const head = m[1].trim();
    if (head) { imageEdits.push({ rel: head, body: m[2] }); at.imageEdits.push(lineOf(m.index)); }
    else { badImageEdits.push("edit-image: (no path on the fence line)"); at.badImageEdits.push(lineOf(m.index)); }
  }
  // `audio-info:<path>` and `edit-audio:<out.wav>` (the media plan's Wave 3, 3C): judged where they run (prompit_audioedit.ts).
  const audioInfos: AudioInfoRequest[] = [];
  const badAudioInfos: string[] = [];
  const audioInfoRe = /^[ \t]*`{3,}audio-info:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = audioInfoRe.exec(text)) !== null) {
    const head = m[1].trim();
    if (head) { audioInfos.push({ rel: head, body: m[2] }); at.audioInfos.push(lineOf(m.index)); }
    else { badAudioInfos.push("audio-info: (no path on the fence line)"); at.badAudioInfos.push(lineOf(m.index)); }
  }
  const audioEdits: AudioEditRequest[] = [];
  const badAudioEdits: string[] = [];
  const audioEditRe = /^[ \t]*`{3,}edit-audio:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = audioEditRe.exec(text)) !== null) {
    const head = m[1].trim();
    if (head) { audioEdits.push({ rel: head, body: m[2] }); at.audioEdits.push(lineOf(m.index)); }
    else { badAudioEdits.push("edit-audio: (no path on the fence line)"); at.badAudioEdits.push(lineOf(m.index)); }
  }
  // `video-info:<path.webm>`: inspect metadata and optionally extract a single frame or a 6-frame contact sheet.
  const videoInfos: VideoInfoRequest[] = [];
  const badVideoInfos: string[] = [];
  const videoInfoRe = /^[ \t]*`{3,}video-info:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = videoInfoRe.exec(text)) !== null) {
    const head = m[1].trim();
    const got: VideoInfoRequest = { rel: head, frameAt: null, frameOut: null, gridOut: null };
    for (const line of m[2].split(/\r?\n/)) {
      if (!line.trim()) continue;
      const kv = /^[ \t]*(grid|frame)[ \t]*:[ \t]*(\S.*?)[ \t]*$/i.exec(line);
      if (!kv) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
      const k = kv[1].toLowerCase();
      if (k === "grid") {
        if (got.gridOut !== null || got.frameOut !== null) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
        got.gridOut = kv[2];
      } else {
        const fm = /^(\S+)\s+(.+)$/.exec(kv[2]);
        if (!fm || got.frameOut !== null || got.gridOut !== null) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
        got.frameAt = fm[1]; got.frameOut = fm[2].trim();
      }
    }
    if (head) { videoInfos.push(got); at.videoInfos.push(lineOf(m.index)); }
    else { badVideoInfos.push("video-info: (no path on the fence line)"); at.badVideoInfos.push(lineOf(m.index)); }
  }
  // `edit-video:<out.webm> [WxH]`: declarative patch-like video editing.
  const videoEdits: VideoEditRequest[] = [];
  const badVideoEdits: string[] = [];
  const videoEditVerb = "edit-video";
  const videoEditRe = new RegExp("^[ \\t]*`{3,}" + videoEditVerb + ":([^`\\n]*)\\n([\\s\\S]*?)```", "gm");
  while ((m = videoEditRe.exec(text)) !== null) {
    let head = m[1].trim(), size: string | null = null;
    const sz = /^(.*\S)\s+[[(<]?(\d{3,4}\s*[x×*]\s*\d{3,4})[\])>]?$/i.exec(head);
    if (sz) { size = sz[2].replace(/\s+/g, ""); head = sz[1].trim(); }
    const got: VideoEditRequest = {
      rel: head, size, src: null, trim: null, cuts: [], replaces: [], concats: [],
      transition: null, speed: null, fit: null, crop: null, captions: null, cues: [], captionStyle: null,
      overlays: [], audio: null, sound: null, fade: null, fps: null,
    };
    for (const line of m[2].split(/\r?\n/)) {
      if (!line.trim()) continue;
      const kv = /^[ \t]*(src|trim|cut|replace|concat|transition|speed|fit|crop|captions|caption|caption-style|overlay|audio|sound|fade|fps)[ \t]*:[ \t]*(\S.*?)[ \t]*$/i.exec(line);
      if (!kv) { if (got.stray === undefined) got.stray = line.trim().slice(0, 120); continue; }
      const k = kv[1].toLowerCase(), v = kv[2];
      if (k === "cut") got.cuts.push(v);
      else if (k === "replace") got.replaces.push(v);
      else if (k === "concat") got.concats.push(v);
      else if (k === "caption") got.cues.push(v);
      else if (k === "overlay") got.overlays.push(v);
      else if (k === "caption-style") { if (got.captionStyle !== null) got.stray ??= line.trim().slice(0, 120); else got.captionStyle = v; }
      else {
        const key = k as "src" | "trim" | "transition" | "speed" | "fit" | "crop" | "captions" | "audio" | "sound" | "fade" | "fps";
        if (got[key] !== null) got.stray ??= line.trim().slice(0, 120);
        else got[key] = v;
      }
    }
    if (head) { videoEdits.push(got); at.videoEdits.push(lineOf(m.index)); }
    else { badVideoEdits.push("edit-video: (no path on the fence line)"); at.badVideoEdits.push(lineOf(m.index)); }
  }
  // `speech:<path.wav> [female|male] [lang]` (AUD): coherent with `image:` and `video:`. Optional voice and language
  // trailing tokens in either order, optional `from: <script.txt|md>` directive at top of body, else inline words.
  const speech: ActionPlan["speech"] = [];
  const badSpeech: string[] = [];
  const speechRe = /^[ \t]*`{3,}speech:([^`\n]*)\n([\s\S]*?)```/gm;
  while ((m = speechRe.exec(text)) !== null) {
    let head = m[1].trim(), voice: string | null = null, language: string | null = null;
    for (let i = 0; i < 2; i++) {
      const vc: RegExpExecArray | null = voice === null ? /^(.*\S)\s+[[(<]?(female|male)[\])>]?$/i.exec(head) : null;
      if (vc) { voice = vc[2].toLowerCase(); head = vc[1].trim(); continue; }
      const lg: RegExpExecArray | null = language === null ? /^(.*\S)\s+[[(<]?(auto|en|ar|zh|da|nl|fi|fr|de|el|he|it|ja|ko|pl|pt|es|sv|tr)[\])>]?$/i.exec(head) : null;
      if (lg) { language = lg[2].toLowerCase(); head = lg[1].trim(); continue; }
      break;
    }
    const d = mediaDirectives(m[2].replace(/\n$/, ""), ["from"]);
    const from = d.lines.find((x) => x.key === "from")?.value ?? null;
    const body = d.rest.trim();
    if (head) {
      speech.push({ rel: head, ...(body ? { text: body } : {}), ...(from ? { from } : {}), ...(voice ? { voice } : {}), ...(language ? { language } : {}) });
      at.speech.push(lineOf(m.index));
    } else {
      badSpeech.push("speech: (no path on the fence line)");
      at.badSpeech.push(lineOf(m.index));
    }
  }
  // An UNLABELLED fence whose body opens with a verb ALONE on its line, or
  // with a `file:`/`patch:`/`continue:` header (v11.73). Nothing here is
  // executed: this is only the report that the block did nothing, so a lost
  // action stops being silent. The verb must be the WHOLE line, which is what
  // keeps a shell snippet ("read -p name x") from ever counting.
  // Scanned on the RAW reply, not the masked text: a `file:` block opened with
  // three backticks NESTS (v11.26), and a reply carrying stray fences can have
  // one swallow most of itself — measured at 65% of the test 1.5 reply, which
  // hid all six of its lost actions. What masking protects against is another
  // verb EXECUTING inside a written document, and nothing here executes.
  // A candidate that really is inside a file the model wrote is skipped, so
  // that case is impossible by construction rather than by luck.
  const looseActions: string[] = [];
  const written = [...longs.files, ...longs.continues, ...longs.labelled].map((f) => f.content).join("\n\u0000\n");
  const LOOSE_VERB_RE = /^(read|search|sandbox|view|render|list|outline|skill|delete|move|copy|run|check|tool|transcribe|speak|meaning)$/i;
  // A fence walk, not a regex: a regex pairing "bare fence ... bare fence" reads a labelled
  // block's CLOSER as the next opener and misses the bare block after it, which is the common
  // shape (a real action, then a lost one). Measured before this walk replaced it. The walk
  // keeps the extractor's rules: a labelled fence while a block is open ends it and opens the
  // next (the chat's rule for narration glued to a closer, v11.1), and inside a block opened
  // with four or more backticks a shorter bare fence is body (v11.6). A block the reply ended
  // INSIDE of is walked again on its own: that is where a swallowed reply hides its lost
  // actions, and nothing inside it was ever written.
  const scanLoose = (text: string): void => {
    let open: { label: string; len: number; body: string[] } | null = null;
    for (const raw of text.split("\n")) {
      const fm = /^[ \t]*(`{3,})[ \t]*(.*)$/.exec(raw);
      if (!fm || (open && open.len > 3 && !fm[2].trim() && fm[1].length < open.len)) { if (open) open.body.push(raw); continue; }
      const info = fm[2].trim();
      if (!open) { open = { label: info, len: fm[1].length, body: [] }; continue; }
      if (open.label === "") {
        const first = (open.body.find((l) => l.trim()) || "").trim();
        const bare = LOOSE_VERB_RE.test(first), header = /^(file|patch|continue|image):\S/i.test(first);
        if (bare || header) {
          const next = (open.body.map((l) => l.trim()).filter(Boolean)[1] || "");
          if (!(written && written.includes(first + "\n" + next))) {    // the model's own file content
            looseActions.push(bare ? (next ? first + " " + next : first) : first);
            if (looseActions.length >= 8) return;
          }
        }
      }
      open = info ? { label: info, len: fm[1].length, body: [] } : null;
    }
    if (open && open.body.length && looseActions.length < 8) scanLoose(open.body.join("\n"));
  };
  scanLoose(rawText);

  // An opener with no closer means the reply ran out mid-block. Remove every
  // COMPLETE fence first; anything still open was cut off.
  // A cut-off block, whatever its fence length, comes from the extractor: it
  // swallowed everything to the end of the reply. The BODY as well as the
  // name — it used to keep only the name and throw the content away, so a
  // reply cut off after two thousand tokens of correct code was a total loss
  // and the model was asked to produce the same file again from nothing.
  // Measured on real runs: 34 of 85 write attempts ended this way. The
  // partial is never written; it is offered back so the model can send only
  // the remainder.
  const truncatedFile = longs.truncated ? longs.truncated.rel : null;
  // v12.73: none of a cut-off ```<language>:<path> block, so it is never continued: a continuation is written as a
  // whole file, and this block may make only a new one. It is named as cut off, and nothing of it is written.
  const truncatedBody = longs.truncated && !longs.truncated.label ? longs.truncated.body : "";
  // Strip fenced blocks first: a file that documents this protocol would
  // otherwise end the run the moment it was written.
  const taskComplete = TASK_COMPLETE_RE.test(text.replace(/```[\s\S]*?```/g, ""));
  // NOTATION SLIPS (v11.99), taken out before anything counts or runs.
  const malformed: string[] = [];
  const slip = (verb: string, rel: string, takesRange: boolean): boolean => {
    const why = notationSlip(verb, rel, takesRange);
    if (why) malformed.push(why);
    return !why;
  };
  // Each list is sifted with its block lines (PlanAt), so item k and line k stay together.
  const sift = <T>(arr: T[], ats: number[], keep: (x: T) => boolean): void => {
    const kept: T[] = [], keptAt: number[] = [];
    arr.forEach((x, k) => { if (keep(x)) { kept.push(x); keptAt.push(ats[k]); } });
    arr.length = 0; arr.push(...kept);
    ats.length = 0; ats.push(...keptAt);
  };
  malformed.push(...codeInSandbox, ...codeInRead);
  // A VERB WITHOUT ITS PATH (v12.4): ```patch, ```file or ```continue with the
  // path on the NEXT line. Every one of those verbs takes its path after the
  // colon on the fence line, so nothing matched and nothing ran, and nothing
  // said so either: the loose-action scan only reads UNLABELLED blocks.
  // Measured across every transcript on this machine: 12, in three projects
  // and three models (Qwen 3.8 27B on test 1.9.2 sent four in a row). Never
  // run on a guess, for the loose-action reason; a fence inside a file the
  // model wrote is that file's content, not a command. Since v12.21 a `file`
  // whose next line is plainly a path is no guess and is written (see
  // extractFileFences); every other form here is still reported, not run.
  {
    const lines = rawText.split("\n");
    for (let i = 0; i < lines.length && malformed.length < 8; i++) {
      const f = /^[ \t]*`{3,}[ \t]*(patch|file|continue|image)[ \t]*$/i.exec(lines[i]);
      if (!f) continue;
      const next = (lines[i + 1] ?? "").trim();
      if (!next || /^`{3,}/.test(next)) continue;
      if (written && written.includes(lines[i].trim() + "\n" + lines[i + 1])) continue;
      const verb = f[1].toLowerCase();
      // Written by the extractor above (v12.21), or next-line patch, or the model's own file content.
      if (verb === "file" && nextLineFileAt(lines, i) !== null) continue;
      if (verb === "patch" && nextLinePatchAt(lines, i) !== null) continue;
      malformed.push(`${"```"}${verb} with the path on the next line runs nothing: the path goes on the fence line after a colon, as in ${"```"}${verb}:${next.slice(0, 120)}`);
    }
  }
  sift(files, at.files, (x) => slip("file", x.rel, false));
  sift(continues, at.continues, (x) => slip("continue", x.rel, false));
  // read and patch TAKE a range; the parser has already split it off.
  sift(patches, at.patches, (x) => slip("patch", x.rel, true));
  sift(reads, at.reads, (x) => slip("read", x.rel, true));
  sift(outlines, at.outlines, (x) => slip("outline", x, false));
  sift(views, at.views, (x) => slip("view", x, false));
  // T5: the steps follow their render through the slip check (one judgement each, in order).
  const renderKept = renders.map((x) => slip("render", x, false));
  let renderK = 0;
  sift(renders, at.renders, () => renderKept[renderK++]);
  const renderSteps = renderStepsAll.filter((_, k) => renderKept[k])[0] ?? "";
  sift(images, at.images, (x) => slip("image", x.rel, false));
  sift(records, at.records, (x) => slip("record", x.rel, false));
  sift(pdfs, at.pdfs, (x) => slip(pdfVerbWord(x.verb), x.rel, false));
  sift(transcribes, at.transcribes, (x) => slip("transcribe", x, false));
  sift(speaks, at.speaks, (x) => slip("speak", x, false));
  sift(speech, at.speech, (x) => slip("speech", x.rel, false));
  sift(lists, at.lists, (x) => slip("list", x, false));
  sift(sandboxes, at.sandboxes, (x) => slip("sandbox", x, false));
  sift(fileOps, at.fileOps, (x) => slip(x.kind, x.from, false) && (x.to ? slip(x.kind, x.to, false) : true));
  const actionCount = files.length + continues.length + patches.length + badPatches.length + searches.length + finds.length +
    runs.length + reads.length + outlines.length + skillReqs.length + checks.length + sandboxes.length +
    rejectedRuns.length + lists.length + fileOps.length + badFileOps.length + renders.length + images.length + badImages.length +
    videos.length + badVideos.length + records.length + badRecords.length + pdfs.length + badPdfs.length + inspects.length + badInspects.length + svgs.length + badSvgs.length + imageEdits.length + badImageEdits.length + audioInfos.length + badAudioInfos.length + audioEdits.length + badAudioEdits.length + videoInfos.length + badVideoInfos.length + videoEdits.length + badVideoEdits.length + labelledFiles.length + transcribes.length + speaks.length + speech.length + badSpeech.length + meanings.length;
  return {
    files, patches, badPatches, badPatchKinds, looseActions, malformed, searches, searchOpts, finds, meanings, runs, reads, outlines, views, tools: toolReqs, skills: skillReqs, checks, sandboxes,
    renders, renderSteps, images, badImages, videos, badVideos, records, badRecords, pdfs, badPdfs, inspects, badInspects, svgs, badSvgs, imageEdits, badImageEdits, audioInfos, badAudioInfos, audioEdits, badAudioEdits, videoInfos, badVideoInfos, videoEdits, badVideoEdits, transcribes, speaks, speech, badSpeech, lists, fileOps, badFileOps,
    truncatedFile, truncatedBody, continues, taskComplete, actionCount, rejectedRuns, mappedRuns,
    nextLinePaths: longs.nextLine, labelledFiles, at, truncatedAt: longs.truncatedAt,
  };
}

/** Next version: what PROMPIT did with one item of an action block. */
export type ActOutcomeKind = "done" | "refused" | "held" | "unchanged" | "not run";
export const ACT_OUTCOME_KINDS: readonly ActOutcomeKind[] = ["done", "refused", "held", "unchanged", "not run"];
/** One item's outcome, kept with its reply so the chat draws it after a reload as it drew it live. `at` is the line its
 *  block opens on in that reply, `head` that line trimmed (the page draws an outcome only on the block whose opener
 *  still reads so), `why` PROMPIT's reason as the model was told it, capped. Data the page shows as text. */
export interface ActOutcome { at: number; head: string; o: ActOutcomeKind; why?: string; d?: ActDiff; r?: ActReason }
/** Next version ("Pep: Patch, move, copy and delete"; Planning's R4): why an item did not land, as a code of this closed
 *  list, kept on its outcome (`r`) beside the operator's words. Only Pep sets one; the model is told the phrase, never
 *  `why` (pepUnappliedLine). An item with no code is told as plain "refused", a held one as "held". */
export const ACT_REASONS = {
  quote: "quoted lines not found exactly once",
  leak: "the new lines hold a marker line",
  range: "line ranges are not taken in Pep",
  missing: "the file is not there",
  exists: "the destination already exists",
  fenced: "the project's rules fence it",
  rules: "refused by the project's rules",
  notext: "not a text file",
  home: "not offered in PROMPIT Chats, where nothing could bring the file back",
  confined: "the confined writer cannot take this folder",
  limit: "over the most one reply may do",
  stopped: "stopped",
  cut: "cut off",
  notrun: "Pep does not run this",
} as const;
export type ActReason = keyof typeof ACT_REASONS;
/** Whether `x` is a code of ACT_REASONS. */
export function isActReason(x: unknown): x is ActReason {
  return typeof x === "string" && Object.prototype.hasOwnProperty.call(ACT_REASONS, x);
}
export const ACT_HEAD_CHARS = 120;
export const ACT_WHY_CHARS = 300;
/** The most items one reply's outcomes keep; a reply with more keeps the first, and the rest draw as before. */
export const ACT_MAX_ITEMS = 200;

/** Cut to `n` characters with an ellipsis, never splitting a surrogate pair. PURE. */
function capText(s: string, n: number): string {
  if (s.length <= n) return s;
  let end = n - 1;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end) + "…";
}

/** Next version, LINE COUNTS: what one write PROMPIT made changed, kept on its item's outcome (`d`, only on a "done" write of
 *  a file, continue or patch block): the lines it added and removed, by a line diff of the file before and after (an
 *  unchanged line is neither; `del` is absent for a file that did not exist), and, for the page's red and green view
 *  only, `rows`: the changed stretches with ACT_DIFF_CONTEXT unchanged lines around each, one string a row, its first
 *  character saying what it is ("-" removed, "+" added, " " unchanged, "~" lines left out between two stretches), bounded
 *  by ACT_DIFF_MAX_ROWS and ACT_DIFF_MAX_CHARS (`cut` when the view stops early; the counts are always whole). The rows
 *  are redacted as the chat's stored text is, and never put in anything sent to a model, a connector, the outbox or a
 *  handoff: foldOutcomeLine, the one outcome text a model reads, never reads `d`. Data the page shows as text. */
export interface ActDiff { add: number; del?: number; rows?: string[]; cut?: true }
export const ACT_DIFF_MAX_ROWS = 200;
export const ACT_DIFF_MAX_CHARS = 32_000;
export const ACT_DIFF_LINE_CHARS = 400;
export const ACT_DIFF_CONTEXT = 2;
/** The most edits the line diff looks for, and the most lines it compares, past the lines both sides share at the start
 *  and the end. Past either, the stretch between is counted as all removed and all added: still a true account of the
 *  write, though not the smallest. Bounds the time and memory one write can cost the server. */
export const ACT_DIFF_MAX_EDITS = 1000;
export const ACT_DIFF_MAX_LINES = 50_000;

/** A text as lines for the diff: CRLF read as LF, so a file's own line endings are not counted as changes, and its last
 *  newline ends its last line rather than starting an empty one. PURE. */
function diffLinesOf(s: string): string[] {
  if (s === "") return [];
  const l = s.replace(/\r\n/g, "\n").split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
}

/** The shortest edit script from `a` to `b` (Myers' O(ND) diff, PROMPIT's own), one entry a line: "=" kept, "-" removed,
 *  "+" added; or null when it needs more than `maxEdits` edits. PURE. */
function editScript(a: string[], b: string[], maxEdits: number): ("=" | "-" | "+")[] | null {
  const n = a.length, m = b.length;
  const lim = Math.min(n + m, maxEdits);
  const off = lim + 1;
  const v = new Int32Array(2 * lim + 3);
  /** v as it stood before each step d, the window k = -d-1 .. d+1, read as trace[d][k + d + 1]. */
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= lim && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return null;
  const ops: ("=" | "-" | "+")[] = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const w = trace[d];
    const k = x - y;
    const pk = k === -d || (k !== d && w[k - 1 + d + 1] < w[k + 1 + d + 1]) ? k + 1 : k - 1;
    const px = w[pk + d + 1], py = px - pk;
    while (x > px && y > py) { ops.push("="); x--; y--; }
    if (x === px) { ops.push("+"); y--; } else { ops.push("-"); x--; }
  }
  while (x > 0 && y > 0) { ops.push("="); x--; y--; }
  return ops.reverse();
}

/** The line diff of `before` and `after`: one entry a line, in order, and the lines of each side. PURE. */
export function lineDiff(before: string, after: string): { ops: ("=" | "-" | "+")[]; a: string[]; b: string[]; add: number; del: number } {
  const a = diffLinesOf(before), b = diffLinesOf(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const ma = a.slice(p, a.length - s), mb = b.slice(p, b.length - s);
  const mid = ma.length + mb.length > ACT_DIFF_MAX_LINES ? null : editScript(ma, mb, ACT_DIFF_MAX_EDITS);
  const ops: ("=" | "-" | "+")[] = [
    ...Array<"=">(p).fill("="),
    ...(mid ?? [...Array<"-">(ma.length).fill("-"), ...Array<"+">(mb.length).fill("+")]),
    ...Array<"=">(s).fill("="),
  ];
  let add = 0, del = 0;
  for (const o of ops) { if (o === "+") add++; else if (o === "-") del++; }
  return { ops, a, b, add, del };
}

/** Rows bounded as ActDiff keeps them: each row's text capped at ACT_DIFF_LINE_CHARS, at most ACT_DIFF_MAX_ROWS rows and
 *  ACT_DIFF_MAX_CHARS characters in all, the rest left out and the view marked cut. PURE. */
function boundRows(rows: string[], cut: boolean): { rows: string[]; cut: boolean } {
  const out: string[] = [];
  let chars = 0;
  for (const r of rows) {
    const row = r.slice(0, 1) + capText(r.slice(1), ACT_DIFF_LINE_CHARS);
    if (out.length >= ACT_DIFF_MAX_ROWS || chars + row.length > ACT_DIFF_MAX_CHARS) return { rows: out, cut: true };
    out.push(row);
    chars += row.length;
  }
  return { rows: out, cut };
}

/** What one write changed (ActDiff): `before` the file as it was (null when there was none), `after` what was written.
 *  With `rows`, the changed stretches for the page, from the two texts as `clean` (the chat's redaction) leaves them, and
 *  only when cleaning leaves every line where it was: a secret that spans lines is cut whole, never half. PURE given
 *  `clean`. */
export function actDiff(before: string | null, after: string, rows: boolean, clean: (s: string) => string = (s) => s): ActDiff {
  if (before === null) return { add: diffLinesOf(after).length };
  const diff = lineDiff(before, after);
  const base: ActDiff = { add: diff.add, del: diff.del };
  if (!rows || (!diff.add && !diff.del)) return base;
  const ca = diffLinesOf(clean(before)), cb = diffLinesOf(clean(after));
  if (ca.length !== diff.a.length || cb.length !== diff.b.length) return { ...base, cut: true };
  // Each entry with its text, then the ones within ACT_DIFF_CONTEXT of a change kept, a "~" between two kept stretches.
  const all: string[] = [];
  let i = 0, j = 0;
  for (const o of diff.ops) {
    if (o === "=") { all.push(" " + cb[j]); i++; j++; }
    else if (o === "-") all.push("-" + ca[i++]);
    else all.push("+" + cb[j++]);
  }
  const keep = new Uint8Array(all.length);
  diff.ops.forEach((o, k) => {
    if (o === "=") return;
    for (let q = Math.max(0, k - ACT_DIFF_CONTEXT); q <= Math.min(all.length - 1, k + ACT_DIFF_CONTEXT); q++) keep[q] = 1;
  });
  const picked: string[] = [];
  let gap = false;
  all.forEach((r, k) => {
    if (!keep[k]) { gap = picked.length > 0; return; }
    if (gap) { picked.push("~"); gap = false; }
    picked.push(r);
  });
  const b = boundRows(picked, false);
  return { ...base, rows: b.rows, ...(b.cut ? { cut: true as const } : {}) };
}

/** A stored ActDiff, or undefined when it is not one. PURE. */
function cleanActDiff(raw: unknown): ActDiff | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const count = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
  if (!count(r.add) || (r.del !== undefined && !count(r.del)) || (r.cut !== undefined && r.cut !== true)) return undefined;
  if (r.rows !== undefined) {
    if (!Array.isArray(r.rows) || r.rows.length > ACT_DIFF_MAX_ROWS) return undefined;
    let chars = 0;
    for (const x of r.rows) {
      if (typeof x !== "string" || x.length > ACT_DIFF_LINE_CHARS + 1 || !(/^[-+ ]/.test(x) || x === "~")) return undefined;
      chars += x.length;
    }
    if (chars > ACT_DIFF_MAX_CHARS) return undefined;
  }
  return {
    add: r.add as number, ...(r.del !== undefined ? { del: r.del as number } : {}),
    ...(r.rows !== undefined ? { rows: (r.rows as string[]).slice() } : {}), ...(r.cut ? { cut: true as const } : {}),
  };
}

/** An ActDiff's rows cleaned again by `clean`, as recleanActOutcomes cleans a reason, and bounded again. PURE given
 *  `clean`. */
function recleanActDiff(d: ActDiff, clean: (s: string) => string): ActDiff {
  if (!d.rows) return { ...d };
  const b = boundRows(d.rows.map((r) => r === "~" ? r : r.slice(0, 1) + clean(r.slice(1)).replace(/\r?\n/g, " ")), !!d.cut);
  return { add: d.add, ...(d.del !== undefined ? { del: d.del } : {}), rows: b.rows, ...(b.cut ? { cut: true as const } : {}) };
}

/** Next version, the fold (prompit_loop.ts): one item of a folded reply in PROMPIT's record, from its recorded outcome,
 *  PURE: the block's opening line without its fence marks, the outcome, and when it is not "done" the recorded reason in
 *  brackets, up to its first line break (a reason can go on with a file's own lines, which never enter the record). */
export function foldOutcomeLine(a: ActOutcome): string {
  const head = String(a.head ?? "").replace(/^\s*(`{3,}|~{3,})\s*/, "").trim();
  const why = a.o !== "done" && a.why ? String(a.why).split("\n")[0].trim() : "";
  return `- ${head}: ${a.o}${why ? ` (${why})` : ""}`;
}

/** Next version: the outcomes of one reply's items, by position. `set` names an item by its list and index in the plan
 *  parsed from `text` (ActionPlan.at), and the first outcome set for an item stands. `list` gives them in the order
 *  their blocks stand in the reply, items of one block in their own order. `clean` is applied to the head and the reason
 *  before they are capped (the caller's secret redaction, as for what the model is told). */
export function actRecorder(text: string, plan: Pick<ActionPlan, "at" | "truncatedAt">, clean: (s: string) => string = (s) => s) {
  const lines = text.split("\n");
  const got = new Map<string, ActOutcome & { k: number }>();
  const put = (key: string, line: number | undefined, k: number, o: ActOutcomeKind, why?: string, d?: ActDiff, r?: ActReason) => {
    if (got.has(key) || line === undefined || line < 0 || line >= lines.length) return;
    const head = capText(clean(lines[line].trim()), ACT_HEAD_CHARS);
    const w = o === "done" || why === undefined ? "" : capText(clean(why).trim(), ACT_WHY_CHARS);
    // Next version (Planning's R4): a reason code only on an item that did not land, and only when the caller gives one.
    got.set(key, { at: line, head, o, ...(w ? { why: w } : {}), ...(o === "done" && d ? { d } : {}), ...(o !== "done" && r ? { r } : {}), k });
  };
  return {
    set(kind: PlanAtKind, i: number, o: ActOutcomeKind, why?: string, r?: ActReason): void { put(kind + ":" + i, plan.at[kind]?.[i], i, o, why, undefined, r); },
    /** The item was carried out. (A method, so the loop names no "done" of its own beside its two ways a task ends.)
     *  Next version: with `d`, what its write changed (actDiff), for its card. */
    done(kind: PlanAtKind, i: number, d?: ActDiff): void { put(kind + ":" + i, plan.at[kind]?.[i], i, "done", undefined, d); },
    /** Every item of a list not set yet, from index `from` on. */
    rest(kind: PlanAtKind, from: number, o: ActOutcomeKind, why?: string, r?: ActReason): void {
      const n = plan.at[kind]?.length ?? 0;
      for (let i = from; i < n; i++) put(kind + ":" + i, plan.at[kind][i], i, o, why, undefined, r);
    },
    /** The cut-off block, which holds no item. */
    truncated(o: ActOutcomeKind, why?: string, r?: ActReason): void { if (plan.truncatedAt !== null) put("truncated", plan.truncatedAt, 0, o, why, undefined, r); },
    has(kind: PlanAtKind, i: number): boolean { return got.has(kind + ":" + i); },
    /** Every item of every list not set yet. */
    fill(o: ActOutcomeKind, why?: string, r?: ActReason): void { for (const kind of Object.keys(plan.at) as PlanAtKind[]) this.rest(kind, 0, o, why, r); },
    list(): ActOutcome[] {
      return [...got.values()].sort((a, b) => a.at - b.at || a.k - b.k).slice(0, ACT_MAX_ITEMS)
        .map(({ at, head, o, why, d, r }) => ({ at, head, o, ...(why ? { why } : {}), ...(d ? { d } : {}), ...(r ? { r } : {}) }));
    },
  };
}

/** Next version: the items of the blocks a step cut dropped from a reply (`full` as it arrived, `kept` what stayed), each
 *  "not run" with `why`, what the model is told. They were shown live and never run. PURE. */
export function droppedOutcomes(full: string, kept: string, why: string, clean: (s: string) => string = (s) => s): ActOutcome[] {
  const plan = parseActions(full);
  const from = kept.split("\n").length - 1;        // the line the cut falls in
  const rec = actRecorder(full, plan, clean);
  for (const kind of Object.keys(plan.at) as PlanAtKind[]) plan.at[kind].forEach((line, i) => { if (line >= from) rec.set(kind, i, "not run", why); });
  if (plan.truncatedAt !== null && plan.truncatedAt >= from) rec.truncated("not run", why);
  return rec.list();
}

/** v12.112 (review of PR #83): a kept list's heads and reasons cleaned again by `clean` (the transcript's redaction, on
 *  every save, so a secret known only after an outcome was recorded is cut from it as from the content) and capped as
 *  when recorded, so a cleaned list is still one cleanActOutcomes takes. PURE given `clean`. */
export function recleanActOutcomes(list: ActOutcome[], clean: (s: string) => string): ActOutcome[] {
  return list.map((a) => {
    const why = a.why === undefined ? "" : capText(clean(a.why), ACT_WHY_CHARS);
    return { at: a.at, head: capText(clean(a.head), ACT_HEAD_CHARS), o: a.o, ...(why ? { why } : {}), ...(a.d ? { d: recleanActDiff(a.d, clean) } : {}), ...(a.r ? { r: a.r } : {}) };
  });
}

/** A stored list of outcomes, or undefined when it is not one: data read back from disk or sent by a page. PURE. */
export function cleanActOutcomes(raw: unknown): ActOutcome[] | undefined {
  if (!Array.isArray(raw) || raw.length > ACT_MAX_ITEMS) return undefined;
  const out: ActOutcome[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object") return undefined;
    const r = x as Record<string, unknown>;
    if (!Number.isSafeInteger(r.at) || (r.at as number) < 0 || typeof r.head !== "string" || r.head.length > ACT_HEAD_CHARS) return undefined;
    if (!ACT_OUTCOME_KINDS.includes(r.o as ActOutcomeKind)) return undefined;
    if (r.why !== undefined && (typeof r.why !== "string" || r.why.length > ACT_WHY_CHARS)) return undefined;
    // Next version: what a write changed, on a "done" item only, and only when sound.
    const d = r.d === undefined ? undefined : r.o === "done" ? cleanActDiff(r.d) : undefined;
    if (r.d !== undefined && !d) return undefined;
    // Next version (Planning's R4): a reason code is kept only when it is one of the list, on an item that did not land.
    const code = r.o !== "done" && isActReason(r.r) ? r.r : undefined;
    out.push({ at: r.at as number, head: r.head, o: r.o as ActOutcomeKind, ...(typeof r.why === "string" && r.why ? { why: r.why } : {}), ...(d ? { d } : {}), ...(code ? { r: code } : {}) });
  }
  return out;
}

/** One script INVOCATION as the script's path, or null (v12.5): `deno run
 *  [flags] x.js`, `deno x.js` or `node x.js`, with nothing after the script and
 *  no shell syntax anywhere, and with `bare` a lone script path too. The
 *  flags are never used: the sandbox runs the script under its own. Narrow on
 *  purpose, since what it accepts is run: a pipe, `&&`, `;`, a redirect, a
 *  second argument or any other program leaves it null. */
export function scriptInvocation(line: string, bare: boolean): string | null {
  const s = String(line ?? "").trim();
  const path = String.raw`["']?((?:\.\/)?[^\s"'&|;<>\x60$]+\.(?:js|mjs|ts|mts))["']?`;
  const cmd = new RegExp(String.raw`^(?:deno(?:\s+run)?|node)(?:\s+--?[A-Za-z][\w-]*(?:=[^\s"'&|;<>\x60$]*)?)*\s+` + path + "$", "i");
  const m = cmd.exec(s) ?? (bare ? new RegExp("^" + path + "$", "i").exec(s) : null);
  return m ? m[1].replace(/^\.\//, "") : null;
}

/** A line of JavaScript where a path belongs (v12.5): it opens with a keyword,
 *  ends with a semicolon, or holds an arrow, `console.` or `require(`. A path
 *  with spaces or brackets in it, `tests (old)/run.js`, is not code. */
export function looksLikeCode(line: string): boolean {
  const s = String(line ?? "").trim();
  return /^(?:import|export|const|let|var|function|await|return|if|for|while|class)\b/.test(s)
    || /;\s*$/.test(s) || /=>/.test(s) || /\bconsole\./.test(s) || /\brequire\(/.test(s);
}

/** A later line of a ```read block that is plainly code, not a path (v12.102): what the model expected the file to say,
 *  written under the path it asked for. Narrow on purpose, and never for a line holding a REACH MARKER anywhere: a leading
 *  / \\ or ~, a \\ or // or .. anywhere, a drive letter (a lone letter and a colon), a colon with anything but a space after
 *  it (an NTFS stream, a URL), or a reserved device name. Such a line stays a read request, goes to the path guard and
 *  counts as before, so a probe dressed as code is still charged. Otherwise code is: looksLikeCode, a space and one of
 *  { } ; =, a line of only brackets, commas and semicolons, or a line number (`12:` alone, `12: <code>`, `36  <code>`).
 *  A FILE NAME is never code: a line ending in an extension and holding none of ( ) { } [ ] ; = , or a quote is read,
 *  even when it starts with a word looksLikeCode knows (`export.js`, `import-map.json`, `class notes.md`).
 *  The chat's actionPhrase holds the same rule, and a test runs both copies. */
export function readLineIsCode(line: string): boolean {
  const s = String(line ?? "").trim();
  if (!s) return false;
  if (/^[\\/~]/.test(s) || /\\|\/\/|\.\./.test(s) || /(?:^|[^\w$])[a-z]:/i.test(s) || /:\S/.test(s)
    || /(?:^|[^\w$])(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?![\w$])/i.test(s)) return false;
  const named = (t: string) => /\.[a-z0-9]{1,10}$/i.test(t) && !/[(){}[\];=,'"`]/.test(t);
  const code = (t: string) => !named(t) && (looksLikeCode(t) || (/\s/.test(t) && /[{};=]/.test(t)) || /^[{}()[\];,]+$/.test(t));
  const n = /^\d+(?::\s*|\s+)/.exec(s);
  if (n) { const rest = s.slice(n[0].length); return rest ? code(rest) : /:$/.test(n[0].trim()); }
  return code(s);
}

/** What the model is told once for a read block that held code lines after its path (v12.102). */
export function readCodeNote(first: string, count: number): string {
  return `read ${first.slice(0, 80)}: the ${count} line${count === 1 ? "" : "s"} after it in the block ${count === 1 ? "was" : "were"} code, not paths, and ${count === 1 ? "was" : "were"} not read. ` +
    `A read block holds paths only, one per line. Work from the file's real text in the read result, not from what you expected it to say.`;
}

/** A path that is really PROMPIT's OWN notation, as a sentence for the model,
 *  or null (v11.99). Two shapes, both unable to name any file PROMPIT would
 *  touch (a name holding < > or : is refused on every platform):
 *    - wrapped in <angle brackets>: the placeholder copied from the
 *      instructions, `patch:<path>` or `<test_logic.js>`;
 *    - a :12 or :12-40 line range on a command that takes no range,
 *      `sandbox cube_logic.js:34-60` meaning a read.
 *  Narrow on purpose. A name like `file.txt:hidden` (an NTFS stream) or
 *  anything else refused still goes to the path guard, and still counts. */
export function notationSlip(verb: string, rel: string, takesRange: boolean): string | null {
  const s = String(rel ?? "").trim();
  if (/^<[^<>\n]*>$/.test(s)) {
    return `${verb} ${s}: ${s} is a placeholder from PROMPIT's instructions, not a file name. Write the real path in its place, without the angle brackets.`;
  }
  if (!takesRange) {
    const m = /^([^:<>\n]+):(\d+)(?:-(\d+))?$/.exec(s);
    if (m) {
      const span = m[3] ? `${m[2]}-${m[3]}` : m[2];
      const what = verb === "sandbox" ? "sandbox runs a whole script" : `${verb} takes a whole file`;
      return `${verb} ${s}: ${what}, not a line range. To look at line(s) ${span}, read ${m[1]}:${span}; to ${verb === "sandbox" ? "run it" : verb + " it"}, name ${m[1]} alone.`;
    }
  }
  return null;
}

// A space for the underscore is accepted: the token is typed by people into
// notes other models read, and "[TASK COMPLETE]" then ends a run the same way
// (v11.35). The protocol still teaches the underscore form only.
// v12.75 (review g4 L15): only on a line of its own, as the protocol asks ("on its own line"). Anywhere in a line it ended a
// run on a sentence that merely MENTIONED it ("when finished I will output [TASK_COMPLETE]"), a quotation of the protocol,
// or the model's plan for its last step. Spaces and tabs around it, and a carriage return, are the line's own.
export const TASK_COMPLETE_RE = /^[ \t]*\[TASK[ _]COMPLETE\][ \t\r]*$/im;
