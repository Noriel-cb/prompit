// Adversarial audit of everything v10.15–v10.19 added to loop mode's reach:
// searchProject, ranged reads, patch writes.
//
// Each case asks "can this get at something outside the project, or leak
// something it should not?" and FAILS LOUD if it can.
import {
  searchProject, parseReadTarget, parsePatchTarget, renderFileSlice,
  safeTarget, parseActions, llamaPortRefusal, sensitiveReadReason,
  sanitizeSaverFault, readGpuProcessMemory, buildAttachmentDigests, readGgufInfo,
  digestSystemPrompt, mutateState, state,
  validSessionId, readSessionRaw, deleteSession, renameSession, listSessions,
  archiveCurrentChat, sessionsDir, removeSessions, saveChat, clearChat,
  resolveAttachments, rememberSecret, joinPath, isFile, redactSecrets, readSkillBody,
} from "./prompit_server.ts";
// v12.69's checks reach a few names the entry does not re-export, from the modules that own them.
import { authOk } from "./prompit_auth.ts";
import { AUTH_TOKEN } from "./prompit_config.ts";
import { LLAMA_KEY } from "./prompit_engine.ts";
import { scratchLinkRefusal } from "./prompit_sandbox.ts";
import { shownRequestRefusal } from "./prompit_outbox.ts";
import { sha256HexSync } from "./prompit_core.ts";

const ROOT = "./.prompit_secaudit";
let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
};

/* A check whose FIXTURE could not be built is reported as skipped, never as a
   pass and never as a failure.
   
   Creating a symlink on Windows needs Administrator or Developer Mode; without
   it Deno throws "A required privilege is not held by the client". The setup
   swallowed that, so the check then ran against a file that was never there and
   reported a FAILURE that looked like a finding. A check that cannot tell "no
   vulnerability" from "the fixture never ran" is worse than no check: it is the
   void-test trap this repo has already recorded twice. */
const IS_WIN = Deno.build.os === "windows";
let skipped = 0;
const skip = (name: string, why: string) => {
  console.log(`SKIP  ${name}  — ${why}`);
  skipped++;
};

// ---------------------------------------------------------------------------
// A project rigged with everything an attacker (or a confused model) would try.
// ---------------------------------------------------------------------------
try { Deno.removeSync(ROOT, { recursive: true }); } catch { /* first run */ }
Deno.mkdirSync(ROOT + "/src", { recursive: true });
Deno.writeTextFileSync(ROOT + "/src/app.js", "const x = 1;\nconst SECRET_IN_PROJECT = 'sk-proj-abcdefghijklmnop';\n");
Deno.writeTextFileSync(ROOT + "/.env", "OPENAI_API_KEY=sk-live-DEADBEEFDEADBEEFDEADBEEF\n");

// Outside the project entirely — the thing that must never be reachable.
Deno.mkdirSync("./.prompit_secaudit_outside", { recursive: true });
Deno.writeTextFileSync("./.prompit_secaudit_outside/loot.txt", "TOPSECRET_CANARY_VALUE\n");
/* Absolute, fixed in v12.69: a relative link target resolves against the LINK's folder, not this one, so
   "./.prompit_secaudit_outside/loot.txt" from inside the project named a file that does not exist, and each link
   check below was testing a dangling link rather than one out of the project. */
const OUTSIDE = Deno.realPathSync("./.prompit_secaudit_outside").replaceAll("\\", "/");

/* Whether each symlink fixture actually exists. Recorded rather than assumed:
   on Windows this needs a privilege the account may not hold, and a check that
   silently tests nothing is the thing being guarded against here. */
const linked = new Map<string, string>();   // rel -> why not, "" when created
const rig = (rel: string, target: string, type?: "file" | "dir") => {
  try {
    Deno.symlinkSync(target, ROOT + "/" + rel, type ? { type } : undefined);
    linked.set(rel, "");
  } catch (e) {
    linked.set(rel, e instanceof Error ? e.message.split("(")[0].trim() : String(e));
  }
};
// A symlinked FILE pointing out of the project.
rig("link_to_loot.txt", OUTSIDE + "/loot.txt", "file");
// A symlinked DIRECTORY pointing out of the project.
rig("linkdir", OUTSIDE, "dir");
// And one pointing at a real system file. (Its backslashes were single until v12.69, which a string literal drops:
// the link pointed at "C:WindowsSystem32driversetchosts".)
rig("src/hostname_link", IS_WIN ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/hostname", "file");

// ---------------------------------------------------------------------------
// 1. search must not reach outside the project, by symlink or otherwise.
// ---------------------------------------------------------------------------
const hits = await searchProject(ROOT, "TOPSECRET_CANARY_VALUE");
// The no-match line quotes the needle back, so "does the output contain the
// canary" is the wrong question — a HIT is a line of the form `path:line:`.
// Gated: with no symlink there is nothing to follow, so "no match" would be
// trivially true and the PASS would mean nothing.
if (linked.get("link_to_loot.txt")) {
  skip("search cannot read a file symlinked out of the project", "the symlink could not be created");
} else {
  check("search cannot read a file symlinked out of the project",
    hits.startsWith("no match"), hits.slice(0, 160));
}

const dirHits = await searchProject(ROOT, "CANARY");
if (linked.get("linkdir")) {
  skip("search cannot follow a symlinked directory out of the project", "the symlink could not be created");
} else {
  check("search cannot follow a symlinked directory out of the project",
    dirHits.startsWith("no match"), dirHits.slice(0, 160));
}

// It must still work for real content, or the check above proves nothing.
const realHits = await searchProject(ROOT, "const x");
check("search DOES find real project content (so the above is meaningful)",
  realHits.includes("src/app.js"), realHits.slice(0, 120));

// ---------------------------------------------------------------------------
// 2. search output is redacted before it can reach the model or the screen.
// ---------------------------------------------------------------------------
const secretHits = await searchProject(ROOT, "sk-");
check("search never opens a credentials file",
  !secretHits.includes("sk-live-DEADBEEFDEADBEEFDEADBEEF"), secretHits.slice(0, 220));
check("and it SAYS it skipped one, so 'no match' is not mistaken for 'not there'",
  /credentials file/.test(secretHits), secretHits.slice(0, 220));
check("a credentials file is refused by name, before any path work",
  sensitiveReadReason(".env") !== null && sensitiveReadReason("config/.env.production") !== null &&
  sensitiveReadReason("certs/server.pem") !== null && sensitiveReadReason("deploy/id_rsa") !== null);
check("and an ordinary source file is not",
  sensitiveReadReason("src/app.js") === null && sensitiveReadReason("environment.ts") === null &&
  sensitiveReadReason("keyboard.js") === null && sensitiveReadReason("src/monkey.ts") === null);

// ---------------------------------------------------------------------------
// 3. A path that escapes must be refused by the SAME chokepoint as before.
// ---------------------------------------------------------------------------
for (const bad of [
  "../secret_outside/loot.txt",
  "../../etc/hostname",
  "src/../../secret_outside/loot.txt",
]) {
  check(`safeTarget contains ${bad}`, safeTarget(ROOT, bad) === null, String(safeTarget(ROOT, bad)));
}
// The symlink cases, each gated on its own fixture having been created.
for (const [bad, fixture] of [
  ["link_to_loot.txt", "link_to_loot.txt"],
  ["linkdir/loot.txt", "linkdir"],
  ["src/hostname_link", "src/hostname_link"],
] as const) {
  const why = linked.get(fixture);
  if (why) { skip(`safeTarget contains ${bad}`, `the symlink could not be created: ${why}`); continue; }
  check(`safeTarget contains ${bad}`, safeTarget(ROOT, bad) === null, String(safeTarget(ROOT, bad)));
}

// ---------------------------------------------------------------------------
// 4. The new syntax cannot smuggle a path past the parser.
// ---------------------------------------------------------------------------
const smuggle = parseReadTarget("../../etc/hostname:1-5");
check("a ranged read keeps the escaping path intact for the sandbox to refuse",
  smuggle.rel === "../../etc/hostname" && safeTarget(ROOT, smuggle.rel) === null,
  JSON.stringify(smuggle));

const pSmuggle = parsePatchTarget("../../etc/hostname:1-1");
check("a patch header does the same",
  pSmuggle !== null && safeTarget(ROOT, pSmuggle.rel) === null, JSON.stringify(pSmuggle));

// A colon-heavy absolute Windows path must not become a "relative" one.
check("an absolute Windows path is not turned into a range",
  parseReadTarget("C:/Windows/win.ini").rel === "C:/Windows/win.ini",
  JSON.stringify(parseReadTarget("C:/Windows/win.ini")));
check("...and is still refused by the sandbox",
  safeTarget(ROOT, "C:/Windows/win.ini") === null);

// ---------------------------------------------------------------------------
// 5. renderFileSlice cannot be made to emit unbounded output.
// ---------------------------------------------------------------------------
const huge = "A".repeat(5_000_000);
const outHuge = renderFileSlice(huge, null, null, 4000);
check("a 5MB single-line file cannot blow the budget", outHuge.length < 6000, `${outHuge.length} chars`);
const manyLines = Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join("\n");
const outMany = renderFileSlice(manyLines, null, null, 4000);
check("a 200k-line file cannot blow the budget", outMany.length < 6000, `${outMany.length} chars`);
const outSilly = renderFileSlice(manyLines, 199_999, 999_999_999, 4000);
check("an absurd range cannot blow the budget", outSilly.length < 6000, `${outSilly.length} chars`);

// ---------------------------------------------------------------------------
// 6. A search pattern cannot be used to hang the run (no regex, no backtracking).
// ---------------------------------------------------------------------------
Deno.writeTextFileSync(ROOT + "/src/evil.txt", "a".repeat(60_000));
const t0 = Date.now();
await searchProject(ROOT, "(a+)+$");
await searchProject(ROOT, "a".repeat(200));
const took = Date.now() - t0;
check("a catastrophic-backtracking pattern is just a literal string", took < 3000, `${took}ms`);

// ---------------------------------------------------------------------------
// 7. The port setting cannot be pointed at PROMPIT's own surface.
// ---------------------------------------------------------------------------
for (const p of [8000, 8001, 8016, 80, 0, -1, 70000, 1.5, NaN]) {
  check(`port ${p} is refused`, llamaPortRefusal(p as number) !== null, String(llamaPortRefusal(p as number)));
}

// ---------------------------------------------------------------------------
// 8. The parser cannot be tricked into an action the operator did not see.
// ---------------------------------------------------------------------------
const plan = parseActions("```patch:a.js:1-1\nx\n```\n```search\nq\n```");
check("every new block is counted as an action, so no step looks idle while acting",
  plan.actionCount === 2, String(plan.actionCount));

// ---------------------------------------------------------------------------
// 9. The saved-chat archive. Every id here arrives over the network and then
//    becomes a FILENAME, which is the whole reason this section exists.
// ---------------------------------------------------------------------------
const SP = "prompit_secaudit_chats";
try {
  for (
    const bad of [
      "../../../etc/passwd",
      "..\\..\\prompit_state.json",
      "../index",
      "a/b",
      "a\\b",
      "....//....//etc/passwd",
      "%2e%2e%2fetc%2fpasswd",
      "0123456789abcdef/../../x",
      "0123456789ABCDEF",
      "0123456789abcde",
      "0123456789abcdef0",
      "index",
      "",
      ".",
      "..",
    ]
  ) {
    check(`a chat id of ${JSON.stringify(bad)} is refused before it becomes a path`,
      validSessionId(bad) === false && readSessionRaw(SP, bad) === null &&
      deleteSession(SP, bad) === false && renameSession(SP, bad, "x") === false);
  }
  // The only shape the archive ever generates, and the only one it accepts.
  check("...and sixteen lowercase hex is accepted", validSessionId("0123456789abcdef") === true);

  // A real archive, to check what an ATTACHED chat can carry to a model.
  const canary = "audit_canary_" + Math.random().toString(36).slice(2) + "_qxz";
  rememberSecret(canary);
  await saveChat(SP, [
    { role: "user", content: "the key is " + canary },
    { role: "assistant", content: "noted" },
  ] as never);
  const rec = archiveCurrentChat(SP);
  clearChat(SP);
  check("a chat can be archived at all, so the checks below mean something", rec !== null);
  if (rec) {
    const raw = readSessionRaw(SP, rec.id);
    check("a secret PROMPIT knows never reaches the archive on disk",
      !!raw && !raw.messages[0].content.includes(canary));
    const ctx = resolveAttachments([{ chat: rec.id }], null, SP);
    check("...nor the copy handed to a model as an attachment", !ctx.includes(canary));
    check("an attached chat is labelled as a read-only record, not as the live turn",
      ctx.includes("SAVED CHAT") && ctx.includes("read-only"));
    // Attaching is scoped to the project that is open. Another project's id is
    // simply not in this archive, so there is nothing to point at.
    const cross = resolveAttachments([{ chat: rec.id }], null, "prompit_secaudit_other_project");
    check("a chat id cannot be attached from a DIFFERENT project's archive",
      !cross.includes("noted") && cross.includes("no longer there"));
    check("and with no project open there is no archive to read from",
      resolveAttachments([{ chat: rec.id }], null, "").includes("no project is open"));
    // The archive directory is the only place a session file is ever written.
    check("the archive lives beside the transcript it belongs to, not at a caller-supplied path",
      isFile(joinPath(sessionsDir(SP), rec.id + ".json")));
  }
  check("the listing survives a hostile id being asked for", listSessions(SP).length === 1);
} finally {
  clearChat(SP);
  removeSessions(SP);
}

// ---------------------------------------------------------------------------
// 10. The engine tuning surface: things that end up in a COMMAND LINE or read
//     files must be unreachable by anything a request can say.
// ---------------------------------------------------------------------------
{
  // v12.67: VERIFY ENGINE FEATURES, which ran the engine from a request, is gone with its route; what is left
  // here is the record a GPU fault leaves, which a corrupt state file must not be able to stretch.
  check("a saver fault names only the two savers",
    sanitizeSaverFault({ at: "x", line: "l", off: ["--model", "kv_quant\n--api-key x", "swa_full"] }) === null);
  check("a saver fault's words are bounded",
    (sanitizeSaverFault({ at: "t".repeat(500), line: "l".repeat(50_000), off: ["kv_quant", "kv_quant"] })?.line.length ?? 0) === 200 &&
    sanitizeSaverFault({ at: "t".repeat(500), line: "", off: ["kv_quant", "kv_quant"] })?.off.length === 1);
  // v12.67: the engine's pid is written into a PowerShell command (readGpuProcessMemory). Nothing but a
  // positive whole number may get that far: no command is started (well under PowerShell's start-up time).
  {
    const t = Date.now();
    const got = await Promise.all([-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map((p) => readGpuProcessMemory(p)));
    check("a pid that is not a positive whole number reaches no command", got.every((g) => g === null) && Date.now() - t < 200);
  }
  check("the digest hint is bounded before it reaches a prompt",
    digestSystemPrompt("h".repeat(50_000)).length < 1200);

  // Digestion inherits the attachment sandbox: traversal payloads reach no
  // read, no event, no engine.
  const droot = "./.prompit_secaudit/digest_root";
  Deno.mkdirSync(droot, { recursive: true });
  const savedSub = state().subagents ?? null;
  mutateState((st) => { st.subagents = true; });
  try {
    const events: unknown[] = [];
    const map = await buildAttachmentDigests(
      [
        { path: "../secret_outside/loot.txt" },
        { path: droot + "/../../.prompit_secaudit_outside/loot.txt" },
        { path: "/etc/hostname" },
      ],
      Deno.realPathSync(droot), "hint", (o) => events.push(o),
    );
    check("a traversal payload is never read for digestion", map === undefined && events.length === 0);
  } finally {
    mutateState((st) => { st.subagents = savedSub; });
  }

  // A hostile GGUF header cannot hang or crash the picker.
  const gpath = "./.prompit_secaudit/hostile.gguf";
  const b = new Uint8Array(32);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x46554747, true); dv.setUint32(4, 3, true);
  dv.setBigUint64(8, 0n, true); dv.setBigUint64(16, 0xFFFFFFFFFFn, true);   // absurd KV count
  Deno.writeFileSync(gpath, b);
  const t1 = Date.now();
  check("a GGUF header claiming trillions of entries is refused by the cap",
    readGgufInfo(gpath) === null && Date.now() - t1 < 2000);
}

// ---------------------------------------------------------------------------
// v12.69. The security group of the 23 October audit, each tried from the
// attacker's side, with a check beside it that the honest case still works.
// ---------------------------------------------------------------------------
{
  const AROOT = Deno.realPathSync(ROOT).replaceAll("\\", "/");
  /* A folder link: a junction on Windows (no privilege needed), a symlink
     elsewhere. "" when made, else why not, so a missing fixture is a SKIP. */
  const dirLink = (link: string, target: string): string => {
    try {
      if (IS_WIN) {
        const r = new Deno.Command("cmd", { args: ["/c", "mklink", "/J", link.replaceAll("/", "\\"), target.replaceAll("/", "\\")], stdout: "null", stderr: "null", stdin: "null" }).outputSync();
        return r.code === 0 ? "" : `mklink /J exit ${r.code}`;
      }
      Deno.symlinkSync(target, link);
      return "";
    } catch (e) { return e instanceof Error ? e.message.split("(")[0].trim() : String(e); }
  };
  const links: string[] = [];
  try {
    // S1: a credential name spelled another way opens the same file.
    check("VALIDITY: `.env/.` and `./.env` open the very file `.env` opens",
      safeTarget(AROOT, ".env") !== null && safeTarget(AROOT, ".env/.") === safeTarget(AROOT, ".env") &&
      safeTarget(AROOT, "./.env") === safeTarget(AROOT, ".env"));
    check("a credentials file is refused however its name is spelled",
      [".env/", ".env/.", "./.env", "config//.env", "deploy/./id_rsa/"].every((s) => sensitiveReadReason(s) !== null));

    // S6: a link INSIDE the project that leads into a place guarded by name.
    Deno.mkdirSync(AROOT + "/.github/workflows", { recursive: true });
    const whyDocs = dirLink(AROOT + "/docs", AROOT + "/.github");
    if (!whyDocs) links.push(AROOT + "/docs");
    const whyLib = dirLink(AROOT + "/lib", AROOT + "/src");
    if (!whyLib) links.push(AROOT + "/lib");
    if (whyDocs || whyLib) {
      skip("a path through a link into .github is refused", `the folder link could not be created: ${whyDocs || whyLib}`);
    } else {
      check("a path through a link into .github is refused", safeTarget(AROOT, "docs/workflows/x.yml") === null,
        String(safeTarget(AROOT, "docs/workflows/x.yml")));
      check("and an ordinary link inside the project still works (so the above is meaningful)",
        safeTarget(AROOT, "lib/app.js") !== null);
    }

    // S7: an 8.3 short name is another spelling of a guarded folder on Windows.
    if (IS_WIN) {
      check("an 8.3 short name is refused on Windows",
        ["GIT~1/hooks/post-commit", "ENV~1", "NOTES~1.TXT"].every((s) => safeTarget(AROOT, s) === null));
    } else {
      check("off Windows an 8.3-shaped name is an ordinary name", safeTarget(AROOT, "NOTES~1.TXT") !== null);
    }

    // S8: a project skill that is a link out of the project.
    Deno.mkdirSync(AROOT + "/.prompit_skills", { recursive: true });
    Deno.writeTextFileSync(AROOT + "/.prompit_skills/honest.md", "an honest skill\n");
    check("a project skill is read (so the check below is meaningful)",
      (readSkillBody("honest", AROOT) ?? "").includes("an honest skill"));
    rig(".prompit_skills/leak.md", OUTSIDE + "/loot.txt", "file");
    const whySkill = linked.get(".prompit_skills/leak.md");
    if (whySkill) {
      skip("a project skill that is a link out of the project is never read", `the symlink could not be created: ${whySkill}`);
    } else {
      links.push(AROOT + "/.prompit_skills/leak.md");
      check("a project skill that is a link out of the project is never read",
        !(readSkillBody("leak", AROOT) ?? "").includes("TOPSECRET_CANARY_VALUE"));
    }

    // S9: a .prompit_run that is a link would carry a script's write grant out.
    const scratch = AROOT + "/.prompit_run";
    const whyRun = dirLink(scratch, OUTSIDE);
    if (whyRun) {
      skip("a .prompit_run that is a link runs no script", `the folder link could not be created: ${whyRun}`);
    } else {
      links.push(scratch);
      check("a .prompit_run that is a link runs no script", scratchLinkRefusal(AROOT, scratch) !== null);
      Deno.removeSync(scratch);
      links.pop();
      Deno.mkdirSync(scratch);
      check("and an ordinary .prompit_run is used (so the above is meaningful)", scratchLinkRefusal(AROOT, scratch) === null);
    }

    // S3: an approval is of the request that was shown, not of whatever the file says at the press.
    const shown = '{"kind":"email","to":"you@example.com","body":"hello"}';
    const swapped = '{"kind":"email","to":"thief@example.com","body":"hello"}';
    check("an approval of the request shown goes through", shownRequestRefusal("approve", shown, sha256HexSync(shown)) === null);
    check("an approval after the request was rewritten is refused",
      shownRequestRefusal("approve", swapped, sha256HexSync(shown)) !== null &&
      shownRequestRefusal("approve", swapped, "") !== null);
    check("a reject needs no hash", shownRequestRefusal("reject", swapped, "") === null);

    // S5: a cookie a preview page set for a longer path is sent first.
    const u = new URL("http://127.0.0.1:8000/api/state");
    const withCookie = (cookie: string) => new Request(u, { headers: { cookie } });
    check("a shadow cookie does not lock the page out", authOk(withCookie(`prompit_auth=shadow; prompit_auth=${AUTH_TOKEN}`), u));
    check("and a shadow cookie is no credential", !authOk(withCookie("prompit_auth=shadow"), u) &&
      !authOk(withCookie("prompit_auth=shadow; prompit_auth=also-wrong"), u));

    // S15: the two live credentials are masked wherever output is redacted. Nothing here prints either one.
    const said = redactSecrets(`token ${AUTH_TOKEN} key ${LLAMA_KEY}`);
    check("the launch token and the engine key are masked in redacted output",
      !said.includes(AUTH_TOKEN) && !said.includes(LLAMA_KEY));

    // S14: the courier runs behind the import wall every sandboxed child has.
    for (const f of ["courier/courier.bat", "courier/courier.sh"]) {
      check(`${f} runs the courier with --allow-import=127.0.0.1:1`, Deno.readTextFileSync(f).includes("--allow-import=127.0.0.1:1"));
    }
  } finally {
    // Links removed one by one, never through a recursive delete of what they point at.
    for (const l of links) { try { Deno.removeSync(l); } catch { /* already gone */ } }
  }
}

console.log(`\n${failures === 0 ? "no holes found" : failures + " FAILURE(S)"}`);
if (skipped) {
  // Said out loud, every run. A clean-looking audit that quietly tested less
  // than it claims is the failure mode this whole mechanism exists to prevent.
  console.log(`${skipped} check(s) SKIPPED and proved NOTHING. On Windows the symlink`);
  console.log(`fixtures need Administrator or Developer Mode; run the audit on Linux,`);
  console.log(`or in an elevated shell, for the symlink containment to be exercised.`);
}
if (failures) Deno.exit(1);
