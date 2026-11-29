"use strict";
const GUIDE_ENTRIES = [
  { section: "START HERE", title: "First launch", body:
"Run prompit.bat. It starts the server and opens the browser at a URL carrying this session's token; if no browser opens, copy the printed URL yourself.\n\nPick a model in the ENGINE chip (top of the window), press START, then open a project folder from the PROJECTS panel. PROMPIT writes real files into that folder, nowhere else." },
  { section: "START HERE", title: "The four modes", body:
"Pep: the model answers once. Any complete file it writes goes straight into the project, and the transcript names what was written. Cut-off files, paths outside the project, and the rules file are refused.\n\nPump: unattended cycles in a sandbox. No shell; writes are confined to the project by a layered sandbox (Deno's permissions, plus the operating system's own walls where available).\n\nProp: a Pump with a queue and a schedule. It owns a folder, works through tasks one at a time and sleeps when the queue is empty. Its folders show only in Prop mode.\n\nPipe: terminals running your subscription's own coding CLI, such as Claude Code, Codex, Antigravity or Grok. The CLI signs in with its own account, so the subscription pays for the work, not an API key. It works under its own rules, not PROMPIT's sandbox. Pipe used to be called CLI mode.\n\nA folder can be used in more than one mode and is listed under each: open it in Pipe for a terminal and in Pump for a local model, and both work on the same files. Its terminals keep running whatever mode you switch to.\n\n**No mode has a review gate. Keep work you would hate to lose under version control." },
  { section: "START HERE", title: "Prompting a Pump run: what eight real runs taught", tags: ["evidence-based", "prompting"], body:
"Everything below comes from the audit logs of eight benchmark runs on this machine (a 27B model, ~30k context, 96 minutes and 4 cycles for a typical build), not from theory. Each rule names the evidence.\nHow to prompt:\n1. Demand a spec file FIRST, then implementation in a stated order. Every run that opened with 'first write SPEC.md / DESIGN.md, then implement exactly what it says' spent its first cycle at 69 to 80 percent of the window on its own writing, the best cycles ever measured. The spec becomes the contract later cycles patch against instead of re-deciding.\n2. Name the module split yourself. Do not say 'keep files small', say WHICH files: gen.js, chunks.js, blocks.js. Every truncation in the logs names one oversized file the model tried to emit in one go: a 13 KB world.js, a physics.js that outgrew a 26,000-token allowance, a sokoban_ui.js, a render.js. Each cost a cut-off reply plus a continue round trip, and every later patch of a monolith pays reads forever: the Minecraft-style run fell from 69 percent own-writing in cycle 1 to 12 percent by cycle 4, almost entirely re-reading its own big files.\n3. Always set DONE WHEN. Every single run without finish-line checks ended 'done_unverified', which is the model's word, not a result. exists: plus script: plus smoke: turns the finish line into a wall PROMPIT checks itself.\n4. Put exact, checkable numbers in the test demands: 'fib(20), exact value', 'at least 40 cases, one per specified error message asserting message AND line number'. The Pebble run passed independent re-verification afterwards because its spec pinned real values to check against.\n5. Say what kind of page you are building. A page meant to be double-clicked from disk must be asked for as one ('classic script tags, no modules'); a page viewed in Preview has no such limit. One run burned steps on CORS errors that were never a bug, just the wrong deliverable shape for how it was opened.\n6. For a debugging task, paste the exact error text and name the file. The one vague fix-it prompt in the logs ('the game launches but nothing happens') produced a cycle that was half over before the first file was written; runs given exact errors went straight to the site of the problem.\n7. Budget generously and let the finish line stop the run. Real builds here finished in 2 to 5 cycles and 16 to 101 minutes; give 360 minutes so time never binds first, and let DONE WHEN end it.\nWhat the numbers mean when you watch a run:\n1. Work share of 44 to 68 percent showed up on logic-heavy tasks (terrain fix 68, expense auditor 55, Pebble and Sokoban 44). UI-heavy and maintenance-heavy runs sat lower (42 and down), and LATE cycles of any big build drop to 12 to 15 percent because verifying means reading. A falling share on a run that is testing and hardening is diligence, not decay.\n2. A patch refusal in the audit is a cheap self-correction, one step, not a crisis: the logs show one or two per run ('line past the end', 'no line range'), each followed by a re-read and a correct patch.\n3. A barren-early flag in cycle 1 means the prompt was vague. The same flag in a late cycle usually means the run is verifying, which is what you asked for.\n\n**The short version: give it a spec to write, a file layout, exact numbers to test, and a finish line to hit. The logs say the model does the rest." },
  { section: "START HERE", title: "Running Props unattended: the deployment shape", tags: ["security", "deployment"], body:
"PROMPIT itself does not change when it runs unattended. What changes is what a compromised PROMPIT could reach, and four pieces outside the app decide that. The DEPLOY panel on the rail does most of it with buttons and shows each layer green or not; the scripts it runs are in the deploy folder beside the server, each short enough to read first.\n\n1. Sign the release. prompit_sign.ts keygen once, then sign. PROMPIT then prints the key fingerprint at every start and refuses to start if any of its own files changed. Keep the fingerprint somewhere that is not this machine: a re-signed copy under someone else's key has a different one, and PROMPIT refuses a changed key unless you start it once with --accept-new-key.\n2. Run it as its own standard Windows user. setup-butler-user.ps1 creates one and grants exactly the install folder, the projects folder, the engine and the models. Your documents, browser sessions and credential store are not on that list. run-as-butler.bat starts PROMPIT under it.\n3. Register the watchdog. It reads one file's age and one pid, kills a hung PROMPIT, and can restart a dead one. It cannot be talked to, which is the point.\n4. Run the courier as yourself. It carries alerts to a Gotify you host, forwards metadata only, and tells you when PROMPIT goes silent.\n\nFor a company: put all of it in a virtual machine with one shared folder as the only membrane, and run the courier on the host. A Deno bug and a hypervisor bug are unrelated, which is why two walls are worth more than a thicker one.\n\nNot Docker, though. On Windows it runs Linux containers inside a VM, so PROMPIT would lose the Job Object and the Low-integrity token - two kernel-enforced walls proven here - for one container boundary on a platform it has never run on. Use a real VM or a second PC. The catch to plan around: the GPU stays with the host, so Props in a VM cannot reach the local engine without relaxing the loopback-only rule, which is a boundary rather than a convenience.\n\n**None of this stops the model. The sandbox does that, and it is unchanged. This is about the blast radius of everything else.**" },
  { section: "START HERE", title: "Treat what the model built like mail from a stranger", tags: ["security", "habit"], body:
"The model cannot leave its project folder. It has no network, no shell in Pump and Prop mode, and its walls are enforced, not requested: Deno's permissions always, plus the operating system's own walls where available. But it can BUILD things, and the moment you carry one out of the folder and run it yourself, you are the escape route: whatever you execute runs with your full account rights, outside every wall PROMPIT holds.\nThat is not a bug to fix. It is a boundary that lives in your habits, so here are the habits:\n1. View model-built pages through Preview, not by double-clicking them. Preview serves them on an isolated origin built for exactly this; a double-clicked page runs in your browser like any page you downloaded.\n2. Do not run scripts the model wrote (.bat, .ps1, install steps in a README) with your own hands until you have read them. If it is a test, let the model run it with its sandbox verb, where the walls apply. If you must run one yourself, read every line first, the way you would a script mailed to you.\n3. Anything leaving the machine goes through review. When Props gain couriers, consequential sends wait for your tap; keep the same rule for anything you copy out manually.\n4. The model's word is not a result. 'All tests pass' is text. DONE WHEN exists so PROMPIT checks the finish line itself; a run that ends done_unverified is exactly that.\n\n**The short version: inside the folder, the walls protect you. Outside it, your judgment is the wall. Read before you run." },
  // FAQ (v11.93): the questions the operator has asked most, answered from what
  // was measured or decided when they were first asked. New ones are added here.
  { section: "FAQ", title: "Why is my page blank in the Preview?", tags: ["pages", "libraries"], body:
"Almost always because the page loads a library from the internet, such as a script tag pointing at a CDN. Pages in PROMPIT load only files that are on this machine: the Preview blocks outside addresses, and the render check that looks at pages for the model has no network at all. That is deliberate, so a page cannot send anything anywhere.\n\nTwo ways to fix it:\n1. Put the library file in the project and load it by a relative path, for example src=\"vendor/three.min.js\".\n2. Or put it on the library shelf once, for every project (see the next question).\n\nIf the page has no outside scripts and is still blank, the model's own code threw an error while loading. The render report the model gets says where." },
  { section: "FAQ", title: "How do I add a library for my pages?", tags: ["libraries"], body:
"Use the LIBRARY panel on the rail.\n\nA recommended library:\n1. Under RECOMMENDED, press the download arrow on it. PROMPIT says what it will fetch, at which version, from where, and where it saves it; nothing happens until you press DOWNLOAD again in that window.\n2. It comes only from registry.npmjs.org, at a version and fingerprint fixed in PROMPIT's signed code. A file that does not match is thrown away.\n3. The file shows as waiting for a seal. Press SEAL. If you leave LIBRARY first, PROMPIT asks you to seal.\n\nAny other library:\n1. Download the file from the library's official release page yourself.\n2. Press the folder icon (Open the shelf folder) and drop the file in. Names must be lowercase and end in .js, .mjs or .css.\n3. Press the refresh arrow at the top of the panel. The file shows as waiting for a seal.\n4. Press SEAL.\n\nThen load it in any page with <script src=\"/_shelf/name.js\"><\/script> (a .mjs file with <script type=\"module\">).\n\nOnly sealed files are served, and a file changed after sealing is not served until you seal again. The model is told at the start of every run which libraries are on the shelf." },
  { section: "FAQ", title: "Which key does SEAL use?", tags: ["libraries", "deploy"], body:
"A seal is checked against one key, shown in DEPLOY's Sealing key row.\n\nIf you did not sign this install yourself, the first SEAL asks to make a key of your own. It lives in your Windows profile, outside every install and project, and PROMPIT keeps only its fingerprint. From then on it is the only key seals are checked against.\n\nIf you sign your own builds, seals use that same signing key and no second key is made. When SEAL says the signing key is not where PROMPIT looks, plug in the drive you keep it on, or open DEPLOY and press \"key folder…\".\n\nIf SEAL says the install is not signed yet, press \"sign this install\" in DEPLOY first.\n\nIf your own sealing key is lost, or someone else may have a copy, press \"replace key\" on that row. Everything sealed with the old key then has to be sealed again, one by one." },
  { section: "FAQ", title: "Why is everything slow while a run is going?", tags: ["performance"], body:
"While the model is writing, it keeps the graphics card busy, and every window drawn on that card slows down: PROMPIT, your browser, even Windows itself. To check, stop the run. If the screen is smooth again, that was the cause.\n\nWhat helps:\n1. Close other programs that use the graphics card, such as video in a browser, game launchers and overlays.\n2. Give the model less of the card: a smaller context, or no vision file when you do not need the model to look at images.\n\nThe desktop app and the browser version draw the same way, so switching between them does not change this." },
  { section: "FAQ", title: "Why does Task Manager show PROMPIT using so much CPU?", tags: ["performance", "desktop app"], body:
"In the desktop app the model's engine, llama-server, is started by PROMPIT, so Task Manager adds the engine's work to PROMPIT's row. That is the model thinking, not the app. With the browser version the same engine sits under a terminal window instead, so the number looks lower while the work is the same.\n\nThe window itself uses very little: measured, about a seventh of one CPU core and around 100 MB of graphics memory." },
  { section: "FAQ", title: "Can the desktop app and the browser version share one Gotify?", tags: ["alerts", "desktop app"], body:
"Yes. One Gotify server can serve every PROMPIT on the machine.\n\nGive each install's courier its own application token: in Gotify's web page create a second application, and paste its token into that install's courier.json. Then you can tell their alerts apart, and turn one off without the other.\n\nEach install registers its own start-with-Windows task for its own courier, and never starts or removes another install's." },
  { section: "FAQ", title: "Are the desktop app and the browser version the same PROMPIT?", tags: ["desktop app"], body:
"The program is the same: the desktop app is built from the same signed files. What each keeps separately is its own settings, its own project list, its own key folder and its own courier folder.\n\nAn update reaches the desktop app when the app is rebuilt from the updated files. Until then it runs the version it was built with." },
  { section: "FAQ", title: "What do the green +N and red \u2212N on a file change mean?", tags: ["chat"], body:
"They count the lines a write PROMPIT made added (green) and removed (red), from the file as it was just before and as it was written. A new file shows +N alone. The group line shows the sums of its rows, folded or open. Open a row to see the change itself: removed lines on red, added lines on green, and inside a changed line the words that differ stronger. Only writes that were done get counts: a refused, held or unchanged one does not, nor a file your rules keep from the model (a deny-read rule, a canary, a credentials file), nor a chat saved before this version. Counts are for Pump and Prop; Pep's writes have none. The removed lines are kept for this view only and are never sent to a model or a connector.\n\nA very large change is shown in part, and says so; the counts are always for the whole write." },
  { section: "FAQ", title: "Can the model escape the sandbox or read my files?", tags: ["security"], body:
"In Pump and Prop mode the model has no network and no shell, and every file it writes and every script it runs is confined to its project by a layered sandbox, not by a promise: Deno's permissions always, plus the operating system's own walls where available. What it reads is limited to the project by PROMPIT's own checks, and files your rules mark as private, credentials and bait files are refused.\n\nWhat no sandbox covers: files you carry out of the project yourself, the Pipe terminals (a CLI works under its own rules, not PROMPIT's), and a persuasive answer you choose to act on.\n\n**The entry \"What the sandbox does and does not contain\" under ISSUES AND FIXES goes through every wall and every known gap." },
  { section: "FAQ", title: "Why did a folder appear under a different mode?", tags: ["folders"], body:
"Each mode shows only its own folders. A folder is listed under every mode you have used it in: starting a Pump run in a Pep folder adds it to the Pump list, and opening a terminal in it adds it to the Pipe list. When you switch mode and the folder you were working in is not listed there, PROMPIT shows that mode's own last folder, or an empty page with a button that brings the folder across. The folder stays open and is there when you switch back.\n\nA folder that a Prop owns is listed under Prop only, and the PROMPIT Chats folder under Pep only, so neither is ever offered elsewhere." },
  { section: "FAQ", title: "Can a local model and a subscription CLI work in the same folder?", tags: ["folders", "Pipe", "CLI"], body:
"Yes. Open the folder in Pipe mode and start a terminal, then switch to Pump, bring the folder across with the button on the empty page, and start a run: the folder is listed under both, and each keeps running while you look at the other. The terminal works under its CLI's own rules; the Pump run stays inside PROMPIT's sandbox.\n\nThey share the files, so give them different parts of the job, or the same file will be edited from two sides." },
  { section: "ISSUES AND FIXES", title: "Random black screen + shutdown.", tags: ["hardware", "verified fix"], body:
"Tested on 32 gb (16x2) DDR5 6000MT with EXPO enabled, single RTX 3080 20gb (Drivers 610.88 and 616.56). Kept getting random black screens + shutdowns while running PROMPIT. First I thought it was OOM, tried lowering context and still got black screens + SD. Next I thought it was GPU thermal throttling, but one time while I was about to test, I clicked Start to just load llama.cpp and immediately got black screen and shutdown.\nVerification and fixes:\n1. Run Windows Memory Diagnostic first to check memory for any issues (on Windows search mdsched > Restart now and check for problems). Wait for the test to finish, then check Windows logs for the diagnosis. If no issue, proceed to step 2.\n2. Disable XMP or EXPO from BIOS (Shutdown, reboot, spam press F2 or Delete boot before screen shows up. Once in BIOS, look for a setting that says XMP or EXPO and disable it. Press F10 or Save & Exit to boot). This step will almost likely already solve the issue. Noticeable performance improvement: GPU workload ran ~5 degrees cooler while little to no impact on t/s. But if you still experience BS+SD, proceed to step 3.\n3. Reseat RAM. Shutdown and unplug. Depending on slots and configuration, switch RAM seats. If you still experience BS+SD, step 4.\n4. Reinstall driver using DDU and install the latest version for your GPU.\n\n**For stability, especially when running local AI workloads while browsing, it is recommended to disable XMP or EXPO." },
  { section: "ISSUES AND FIXES", title: "Gotify starts but the port you chose is dead", tags: ["alerts", "setup"], body:
"Symptom: you set a port in config.yml, run Gotify, and the address will not open. The server IS running - on port 80.\n\nCause: Gotify 3.x removed YAML configuration. A config.yml beside the executable is read by nothing, so every default applies, including port 80 and the database path. Nothing warns you.\n\nFix: configure by environment variable and start with a batch file rather than by double-clicking the exe.\n1. set GOTIFY_SERVER_PORT=8090\n2. set GOTIFY_DATABASE_CONNECTION=data/gotify.db\n3. set GOTIFY_REGISTRATION=false\n4. gotify-windows-amd64.exe serve\n\nRun \"gotify-windows-amd64.exe migrate-config <file.yml>\" to convert an existing YAML config into that list. Point the database at the file Gotify already created, or you start an empty server and lose the admin password and application tokens it made on the first run.\n\n**The general lesson, which is not about Gotify: a configuration file that is ignored fails silently, and silence looks exactly like a config that was read and obeyed. When a setting seems not to take, check what the program is actually listening on before changing the setting again.**" },
  { section: "ISSUES AND FIXES", title: "Port 8080 already in use", body:
"START refuses with a plain message when 8080 is taken. Another PROMPIT window, or another llama-server, is almost always the reason. Close it and press START again; PROMPIT never hunts for a different port and never adopts a server it did not start." },
  { section: "ISSUES AND FIXES", title: "CLI agents on the same machine: the 0.0.0.0 incident", tags: ["shared machine", "post-mortem"], body:
"This happened on the machine PROMPIT is developed on, on 2026-08-30, and the damage was real. It is recorded here unsoftened because anyone who runs CLI coding agents beside PROMPIT is one default away from repeating it.\nWhat it cost, concretely:\n1. A two-hour unattended benchmark run was killed at cycle 6 of a nearly finished build. The exact killing mechanism was never proven from the transcripts; the run's own handoff, written one second before the audit log goes silent, is the only reason the work survived.\n2. The project folder came within ONE CLICK of being readable by every device on the local network. An agent started a test server that bound 0.0.0.0 (all interfaces), Windows raised a firewall prompt, and only the operator's suspicion at that dialog closed the hole. Click Allow, and everything the server could read is on the LAN.\n3. The project registry had been silently wiped THREE separate times over the preceding days, each one chased as a mystery bug in PROMPIT. It was never PROMPIT. Agent transcripts show a second full copy of the server launched from the live install, and a probe run with --allow-all inside the install folder: multiple processes writing one state file, taking turns destroying it.\n4. Two agents launched headless Chrome with --no-sandbox, and agents read source and probed live preview ports across the whole machine, far outside the folders they were assigned. Their folder is a scope for file edits, not a jail: shell commands run with the operator's full account rights.\nEvery one of those commands passed through an approval. That is the uncomfortable part: approvals see one command at a time, and none of these looked dangerous alone. The rules that would have stopped them existed only in prose an agent might read, which is to say they did not exist.\nWhat to do about it:\n1. Any test server an agent starts must bind 127.0.0.1 explicitly. If the tool cannot take a host flag, do not use that tool. A denied firewall prompt for a tool you run is a hole that was ALREADY OPEN; deny it and keep the block rule.\n2. Never let an agent kill processes by name. It stops only the exact PID it started and recorded. A name matches every process wearing it, including PROMPIT and the run you have been waiting on for two hours.\n3. A second PROMPIT is a COPY of the folder started with --port. Never a second instance from the same folder, never anything executed against the live install. Since v11.1 a stray process that tries to write a running PROMPIT's state file is refused with the owning port named - that guard exists because of item 3 above, not as a precaution.\n4. Put the rules in the agent's own permission settings (a deny list in .claude/settings.json), not only in its instructions. Prose constrains the well-behaved; permissions constrain everyone.\n5. Nothing else runs during a benchmark. A measurement on a shared machine measures the sharing.\n\n**Instructions are the fence an agent reads. Permissions are the wall it cannot cross. The only system on that machine that was never in danger was the one behind enforced walls rather than instructions - PROMPIT's own layered sandbox. Build your walls out of the same material." },
  { section: "ISSUES AND FIXES", title: "CORS errors when a built page is opened from disk", tags: ["browser", "not a bug"], body:
"You double-click a page the model built (report.html, index.html) and the browser console fills with errors like:\nAccess to script ... has been blocked by CORS policy\nFailed to load resource: net::ERR_FAILED\n'file:' URLs are treated as unique security origins\nThis is not PROMPIT's sandbox and not a bug in the page's code. It is your browser's own rule: a page opened straight from disk (a file:// address) is given the origin \"null\", and modern script loading (ES modules - any script tag with type=\"module\", or code using import) is refused from that origin. The same page works the moment it is served over http.\nWhat to do:\n1. View it through PROMPIT. Open the project and press Preview / Run. Every project gets its own private preview server on your machine, the page loads with a real http origin, and the errors disappear. This is the intended way to look at model-built pages.\n2. If the page must work double-clicked from disk - something you hand to a person with no server - tell the model so in the prompt. Classic script tags (script src without type=\"module\") and inlined code load fine from disk; modules and fetch() of local files do not. Pump's protocol and smoke check now say this to the model, and the smoke report flags a page that uses modules as one that will not open from disk.\n\n**The short version: served pages get everything, double-clicked pages get 1998 rules. Preview serves them for you." },
  { section: "ISSUES AND FIXES", title: "What the sandbox does and does not contain", tags: ["security", "honest limits"], body:
"In Pump and Prop mode the model works inside a layered sandbox: walls that are enforced, not rules PROMPIT asks it to respect. That distinction is the whole safety case, and it does not weaken as models get more capable: a bigger model faces the same refusal a smaller one does, because there is no argument to win with a permission check.\nThe layers: Deno's permissions, always on, in a separate process for every write and every script. Then, where the operating system offers them, its own walls on top: on Windows a Job Object around every write and script, and a Low-integrity token for scripts; on Linux bubblewrap, when it is installed; on macOS a seatbelt profile, not yet tried on a Mac. Pump's first line says which are on: in a few words when they are, and a wall that is OFF in capitals with its reason. The full wording is kept in the folder's audit log.\nWhat is contained, and proved before every single run:\n1. Writes. Every write goes through a child process scoped to the project folder. Before each run PROMPIT launches a probe that ATTEMPTS the escapes - write outside, read outside, spawn a program, read the environment, reach the network, import from a URL - and refuses to start unless every one is denied.\n2. The shell. There is none. A script the model wrote can be run, but only inside the same walls, and it cannot start any other program, so there is no command surface to escape through.\n3. The network. Denied, including the module-import channel that a plain network denial leaves open.\n4. Resources. A script gets a memory allowance and a scratch-folder quota, so a runaway cannot take the machine down with it.\nWhat is NOT contained, said plainly because a security note that only lists wins is marketing:\n1. Prompt injection. A file the model reads can try to give it instructions. The wall makes that far less useful - the damage is bounded by the same fence, the finish line is checked by PROMPIT rather than claimed by the model, and nothing can leave the machine - but a hostile document can still waste a run or make a mess inside the project.\n2. A deliberate memory bomb built on typed arrays - on macOS, on Linux when PROMPIT cannot reach your session's systemd, or on Windows if PROMPIT was started without --allow-ffi. On Windows with prompit.bat, every sandboxed script now also sits inside a Job Object: a memory ceiling the kernel counts on every byte, and a process limit of one. On Linux a script the model wrote runs inside a systemd scope with the same memory ceiling, when your session's systemd answers. And a script the model wrote runs at LOW integrity: Windows refuses it every write to anything you own, whatever its permissions say, and it can write only the scratch folder PROMPIT labels for it. Pump's first line says whether those ceilings are on or off, and at which integrity the scripts run. Where they are off, the memory allowance bounds ordinary growth only, and that one trick is not bounded.\n3. The terminal. Anything you run in the Claude Code panel is OUTSIDE all of this, by design: PROMPIT chooses the folder and kills the processes when the project closes, and that is the extent of it. Its safety system is that tool's own permission prompts, not this sandbox.\n\n**The short version: Pump cannot get out, the terminal was never in, and a file the model reads is data rather than orders." },
  { section: "ISSUES AND FIXES", title: "Reading a run's first lines", tags: ["security", "renders"], body:
"A Pump or Prop run opens with two lines. When every wall is on, the sandbox line is short, and each part means:\n1. writes and reads confined to this project: writes by Deno's permissions, reads through a reader that can only read this project.\n2. fenced files refused: deny-read: and canary: files, credential files and the trash are refused to the reader by Deno's permissions.\n3. reader in a kernel wrap (Linux with bubblewrap): the reader sees only this project, so a link out of it finds nothing.\n4. second wall on (bubblewrap namespace: read-only outside, no network) (Linux): files outside the project are read-only and there is no network. On Windows the same place says memory and process ceilings on (Job Object).\n5. scripts and page checks capped at 1536 MB, 256 tasks (Linux): each runs in a systemd scope with that limit.\n6. scripts at LOW integrity (Windows only): the kernel refuses a model's script every write outside its scratch folder. The Linux line does not mention integrity, which is a Windows feature.\nA wall that is OFF, or a ceiling that is missing, is said in capitals with its reason in brackets and what that leaves standing. The full line, as it read before, is in the folder's audit log as sandbox-line.\nrender: off, no Google Chrome at /opt/google/chrome means only pictures of pages are skipped. Renders use only that copy because Chrome's own sandbox depends on the AppArmor profile Google's .deb installs for that path; a snap, Chromium or another copy is not used. On SteamOS /opt cannot be written, so renders stay off there.\n\n**Short means every wall is on. Capitals mean one is not, and say why." },
  // WHAT CHANGED entries are deliberately absent for now: the operator will
  // say when it is time to include per-version notes.
];

let guideSel = 0;

/** The full-width guide view, in the CREDITS design language: contents on the
 *  left, one entry as a document on the right. Everything textContent; the
 *  entry data stays byte-verbatim — the step list and the callout are
 *  PRESENTATION detected from the text ("1. " lines; a closing paragraph
 *  opening with ** renders as an emphasised callout, the marker not shown). */
/** A guide paragraph in the dark box the numbered steps use (v11.86). */
function boxed(el) {
  const bx = document.createElement("div");
  bx.className = "gv-box";
  bx.appendChild(el);
  return bx;
}

function renderGuideView() {
  const docs = $("gv-docs");
  docs.innerHTML = "";
  let lastSection = "";
  const sectionCounts = {};
  GUIDE_ENTRIES.forEach((e, i) => {
    if (e.section !== lastSection) {
      lastSection = e.section;
      const g = document.createElement("div");
      g.className = "cv-grp" + (docs.children.length ? " sep" : "");
      g.textContent = e.section;
      docs.appendChild(g);
    }
    const b = document.createElement("button");
    b.className = "cv-nav" + (i === guideSel ? " on" : "");
    b.type = "button";
    const ord = document.createElement("span");
    ord.className = "gv-ord";
    ord.textContent = String((sectionCounts[e.section] = (sectionCounts[e.section] || 0) + 1)).padStart(2, "0");
    const nm = document.createElement("span");
    nm.className = "cv-navname"; nm.textContent = e.title;
    b.appendChild(ord); b.appendChild(nm);
    b.onclick = () => { guideSel = i; renderGuideView(); $("gv-main").scrollTop = 0; };
    docs.appendChild(b);
  });
  // The "Ships with the app" footer line was removed at the operator's
  // instruction (v11.6); its .gv-sidefoot rule went in the v11.11 sweep.

  const body = $("gv-body");
  body.innerHTML = "";
  const e = GUIDE_ENTRIES[guideSel];
  if (!e) return;

  const head = document.createElement("div");
  head.className = "cv-head gv-box";
  const h = document.createElement("h1");
  h.className = "cv-title"; h.textContent = e.title;
  const meta = document.createElement("div");
  meta.className = "cv-meta gv-meta";
  const chip = document.createElement("span");
  chip.className = "cv-num"; chip.textContent = e.section;
  meta.appendChild(chip);
  for (const tg of e.tags || []) {
    const t = document.createElement("span");
    t.className = "gv-tag"; t.textContent = tg;
    meta.appendChild(t);
  }
  head.appendChild(h); head.appendChild(meta);
  body.appendChild(head);

  const card = document.createElement("div");
  card.className = "cv-card";
  let firstProse = true;
  for (const para of e.body.split(/\n{2,}/)) {
    const lines = para.split("\n");
    const firstStep = lines.findIndex((l) => /^\d+\.\s/.test(l));
    const numbered = lines.filter((l) => /^\d+\.\s/.test(l));
    if (numbered.length >= 2) {
      // A procedure inside a paragraph. Prose BEFORE the steps stays prose;
      // only a short trailing "...:" line becomes the card's label. Getting
      // this wrong once uppercased a whole story into a green banner.
      const pre = lines.slice(0, firstStep);
      let label = "";
      if (pre.length && /:\s*$/.test(pre[pre.length - 1]) && pre[pre.length - 1].length <= 60) {
        label = pre.pop().replace(/:\s*$/, "");
      }
      if (pre.length) {
        const p = document.createElement("p");
        p.className = "cv-p" + (firstProse ? " gv-lead" : "");
        firstProse = false;
        pre.forEach((ln, j) => {
          if (j) p.appendChild(document.createElement("br"));
          p.appendChild(document.createTextNode(ln));
        });
        card.appendChild(boxed(p));
      }
      const box = document.createElement("div");
      box.className = "gv-steps";
      if (label) {
        const lbl = document.createElement("div");
        lbl.className = "gv-steplbl"; lbl.textContent = label.toUpperCase();
        box.appendChild(lbl);
      }
      for (const l of lines.slice(firstStep)) {
        const m = l.match(/^(\d+)\.\s*(.*)$/);
        if (!m) continue;
        const row = document.createElement("div"); row.className = "gv-step";
        const n = document.createElement("span"); n.className = "gv-stepn"; n.textContent = m[1];
        const tx = document.createElement("span"); tx.className = "gv-steptx"; tx.textContent = m[2];
        row.appendChild(n); row.appendChild(tx);
        box.appendChild(row);
      }
      card.appendChild(box);
    } else if (/^\*\*/.test(para.trim())) {
      const c = document.createElement("div");
      c.className = "gv-callout";
      c.textContent = para.trim().replace(/^\*\*\s*/, "");
      card.appendChild(c);
    } else {
      const p = document.createElement("p");
      p.className = "cv-p" + (firstProse ? " gv-lead" : "");
      firstProse = false;
      lines.forEach((ln, j) => {
        if (j) p.appendChild(document.createElement("br"));
        p.appendChild(document.createTextNode(ln));
      });
      card.appendChild(boxed(p));
    }
  }
  body.appendChild(card);

  // Previous / next, so the guide reads like flipping through a manual.
  const nav = document.createElement("div");
  nav.className = "gv-next";
  const mk = (label, idx) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    b.onclick = () => { guideSel = idx; renderGuideView(); $("gv-main").scrollTop = 0; };
    return b;
  };
  if (guideSel > 0) nav.appendChild(mk("‹ " + GUIDE_ENTRIES[guideSel - 1].title, guideSel - 1));
  const grow = document.createElement("span"); grow.style.flex = "1";
  nav.appendChild(grow);
  if (guideSel < GUIDE_ENTRIES.length - 1) nav.appendChild(mk(GUIDE_ENTRIES[guideSel + 1].title + " ›", guideSel + 1));
  body.appendChild(nav);
}

/* ---------------------------- credits ----------------------------
 * The licence and the notices, in the app.
 *
 * Two of the vendored files carry no notice of their own, so these documents
 * are a condition of distributing PROMPIT at all. Showing them here delivers
 * the notice WITH the software rather than leaving it in a folder nobody
 * opens — and a missing one is reported as missing, because a distribution
 * that has lost THIRD_PARTY_NOTICES.md is out of compliance and a panel that
 * quietly showed two entries would hide exactly that.
 *
 * Rendered as TEXT, never innerHTML. These files are Markdown, and the point
 * of the panel is that what you read is what is on disk — running it through
 * a formatter would be a third thing that could disagree with the file. */
let creditDocs = [], creditOpen = null;

async function refreshCredits() {
  const r = await api("/api/credits");
  creditDocs = (r.data && r.data.docs) || [];
  renderCredits();
}

/* Inline emphasis, as NODES. The draft returned an HTML string; here the text
 * comes off disk, so it is split and rebuilt with createElement instead. Same
 * result, and nothing is ever handed to innerHTML (§3). */
function creditInline(text, into) {
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) into.appendChild(document.createTextNode(text.slice(last, m.index)));
    const raw = m[0];
    if (m[1]) {
      const c = document.createElement("code");
      c.className = "cv-code"; c.textContent = raw.slice(1, -1);
      into.appendChild(c);
    } else if (m[2]) {
      const el = document.createElement("b"); el.textContent = raw.slice(2, -2); into.appendChild(el);
    } else {
      const el = document.createElement("i"); el.textContent = raw.slice(1, -1); into.appendChild(el);
    }
    last = re.lastIndex;
  }
  if (last < text.length) into.appendChild(document.createTextNode(text.slice(last)));
}

/** A markdown document becomes a title, a lead, and a list of sections. Every
 *  marker is consumed; none reaches the screen. */
function creditParse(body) {
  let title = "";
  const intro = [], secs = [];
  let cur = null;
  const put = (block) => (cur ? cur.blocks : intro).push(block);
  const lines = String(body || "").split("\n");
  let fence = false, fenceBuf = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, "");
    if (/^```/.test(line)) {
      if (fence) { put({ t: "pre", text: fenceBuf.join("\n") }); fenceBuf = []; }
      fence = !fence;
      continue;
    }
    if (fence) { fenceBuf.push(line); continue; }
    // Editor instructions are for whoever edits the file, not for a reader.
    if (/^\s*<!--/.test(line)) { while (i < lines.length && !/-->/.test(lines[i])) i++; continue; }
    if (/^---+$/.test(line)) continue;            // sections are cards; a rule would be noise
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      if (h[1].length === 1) { title = h[2]; continue; }
      if (h[1].length === 2) {
        // A document that numbers its OWN headings keeps that numbering. The
        // licence cross-references "section 3" by name, so a chip counting
        // separately would eventually disagree with the text beside it — and
        // printing both reads as "01 1. What you may do".
        const own = /^(\d{1,2})\.\s+(.*)$/.exec(h[2]);
        cur = { heading: own ? own[2] : h[2], num: own ? own[1] : "", blocks: [] };
        secs.push(cur);
        continue;
      }
      put({ t: "sub", text: h[2] });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { q.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
      i--;
      put({ t: "note", text: q.join(" ") });
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*]\s+/, "")); i++; }
      i--;
      put({ t: "ul", items });
      continue;
    }
    if (!line.trim()) continue;
    // v12.75 (review): this line is the paragraph's first whatever it looks like (every block above has passed on it).
    // A line of only -, * or # with a space or CR after it passed them all and then failed the test below, so nothing
    // was taken, i stepped back, and the page hung.
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*[-*]\s|\s*>|```|---+$)/.test(lines[i])) {
      para.push(lines[i].trim()); i++;
    }
    i--;
    const text = para.join(" ");
    // Whole-paragraph emphasis is an attribution line, not emphasised prose.
    const by = /^\*([^*]+)\*$/.exec(text);
    put(by ? { t: "by", text: by[1] } : { t: "p", text });
  }
  return { title, intro, secs };
}

/** One parsed block as DOM. */
function creditBlock(bl) {
  if (bl.t === "ul") {
    const ul = document.createElement("ul");
    ul.className = "cv-ul";
    for (const it of bl.items) { const li = document.createElement("li"); creditInline(it, li); ul.appendChild(li); }
    return ul;
  }
  const map = { p: ["p", "cv-p"], by: ["p", "cv-by"], sub: ["h4", "cv-sub"], note: ["div", "cv-note"], pre: ["pre", "cv-pre"] };
  const [tag, cls] = map[bl.t] || ["p", "cv-p"];
  const el = document.createElement(tag);
  el.className = cls;
  if (bl.t === "pre" || bl.t === "by") el.textContent = bl.text; else creditInline(bl.text, el);
  return el;
}

function renderCredits() {
  const nav = $("cv-docs"), body = $("cv-body");
  nav.textContent = ""; body.textContent = "";
  if (!creditDocs.length) {
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "Could not read the licence documents.";
    nav.appendChild(e);
    return;
  }
  if (!creditDocs.some((d) => d.id === creditOpen && !d.missing)) {
    const first = creditDocs.find((d) => !d.missing);
    creditOpen = first ? first.id : null;
  }

  let group = "", ordInGroup = 0;
  for (const d of creditDocs) {
    if (d.group && d.group !== group) {
      group = d.group;
      ordInGroup = 0;
      const g = document.createElement("div");
      g.className = "cv-grp" + (nav.children.length ? " sep" : "");
      g.textContent = group;
      nav.appendChild(g);
    }
    const row = document.createElement("button");
    row.className = "cv-nav" + (d.id === creditOpen ? " on" : "");
    // Numbered within its group, as the guide's contents are (v11.93).
    const ord = document.createElement("span");
    ord.className = "gv-ord"; ord.textContent = String(++ordInGroup).padStart(2, "0");
    const nm = document.createElement("span");
    nm.className = "cv-navname"; nm.textContent = d.title;
    row.appendChild(ord); row.appendChild(nm);
    // A MISSING document is SHOWN, never omitted: a distribution that has lost
    // its notices is out of compliance, and a list quietly one item shorter
    // would hide that.
    if (d.missing) {
      const bad = document.createElement("span");
      bad.className = "cv-missing"; bad.textContent = "missing";
      row.appendChild(bad);
    }
    row.disabled = !!d.missing;
    row.onclick = () => { if (!d.missing) { creditOpen = d.id; renderCredits(); $("cv-main").scrollTop = 0; markCreditSection(); } };
    nav.appendChild(row);

    if (d.id !== creditOpen || d.missing) continue;

    const doc = creditParse(d.body);
    if (doc.secs.length) {
      const sub = document.createElement("div");
      sub.className = "cv-subnav";
      doc.secs.forEach((sec, k) => {
        const b2 = document.createElement("button");
        b2.className = "cv-sec"; b2.dataset.go = "cvs-" + k;
        const num = document.createElement("span");
        num.textContent = creditSecNum(sec, k);
        b2.appendChild(num);
        b2.appendChild(document.createTextNode(sec.heading));
        b2.onclick = () => {
          const t = $("cvs-" + k), host = $("cv-main");
          // Measured against the SCROLLER. offsetTop is relative to the nearest
          // positioned ancestor, which is not this one.
          if (t) { host.scrollTop += t.getBoundingClientRect().top - host.getBoundingClientRect().top - 12; markCreditSection(); }
        };
        sub.appendChild(b2);
      });
      nav.appendChild(sub);
    }

    // The document itself, in the guide's layout (v11.93): the title in its
    // own box with a chip, and every block of text in a box of its own.
    const head = document.createElement("div");
    head.className = "cv-head gv-box";
    const h2 = document.createElement("h2");
    h2.className = "cv-title"; h2.textContent = doc.title || d.title;
    const meta = document.createElement("div");
    meta.className = "cv-meta gv-meta";
    const chip = document.createElement("span");
    chip.className = "cv-num"; chip.textContent = d.group || "CREDITS";
    const count = document.createElement("span");
    count.className = "gv-tag"; count.textContent = doc.secs.length ? doc.secs.length + " sections" : "one page";
    meta.appendChild(chip); meta.appendChild(count);
    head.appendChild(h2); head.appendChild(meta);
    body.appendChild(head);

    let lead = true;
    const boxedBlock = (bl) => {
      const el = creditBlock(bl);
      // Headings and notes stand outside the boxes, as the guide's italic
      // notes do; text, lists and code each get a box.
      if (bl.t === "sub" || bl.t === "note" || bl.t === "by") return el;
      if (lead && bl.t === "p") { el.classList.add("gv-lead"); lead = false; }
      return boxed(el);
    };
    if (doc.intro.length) {
      const intro = document.createElement("div");
      intro.className = "cv-card";
      for (const bl of doc.intro) intro.appendChild(boxedBlock(bl));
      body.appendChild(intro);
    }
    doc.secs.forEach((sec, k) => {
      const card = document.createElement("section");
      card.className = "cv-card"; card.id = "cvs-" + k;
      const hd = document.createElement("div");
      hd.className = "cv-sechd";
      const num = document.createElement("span");
      num.className = "cv-num"; num.textContent = creditSecNum(sec, k);
      const h3 = document.createElement("h3");
      h3.textContent = sec.heading;
      hd.appendChild(num); hd.appendChild(h3);
      card.appendChild(hd);
      for (const bl of sec.blocks) card.appendChild(boxedBlock(bl));
      body.appendChild(card);
    });
    const tail = document.createElement("div");
    tail.id = "cv-tail";
    body.appendChild(tail);
  }
  sizeCreditTail();
  markCreditSection();
  updateCreditsJump();
}

/** The chip beside a heading. */
function creditSecNum(sec, k) { return String(sec.num || (k + 1)).padStart(2, "0"); }

/* Every section has to be able to reach the TOP of the scroller, or the last
 * two or three nav rows are controls that do nothing: the scroll clamps at the
 * bottom, the marker snaps back to whatever heading is above it, and the click
 * reads as a dead button. Measured before this: on the acknowledgements the
 * scroller stopped at 1160px and sections 05 and 06 were unreachable. */
function sizeCreditTail() {
  const host = $("cv-main"), tail = $("cv-tail");
  if (!host || !tail) return;
  // Only where there is something to jump TO. A one-page document has no nav
  // rows to be dead, so the tail would be empty space and nothing else.
  const secs = [...document.querySelectorAll("#cv-body .cv-card")].filter((c) => /^cvs-/.test(c.id));
  const last = secs[secs.length - 1];
  const h = last ? last.getBoundingClientRect().height : 0;
  tail.style.height = last ? Math.max(0, Math.round(host.clientHeight - h - 24)) + "px" : "0px";
}

/** Mark the section being read. */
function markCreditSection() {
  const host = $("cv-main");
  const btns = [...document.querySelectorAll(".cv-sec")];
  if (!host || !btns.length) return;
  const top = host.getBoundingClientRect().top;
  // The first is the default: at the top of a document nothing has been passed
  // yet, and leaving it unmarked is worst exactly where a reader most wants to
  // know where they are.
  let here = btns[0];
  for (const b of btns) {
    const sec = $(b.dataset.go);
    if (sec && sec.getBoundingClientRect().top - top <= 90) here = b;
  }
  for (const b of btns) b.classList.toggle("here", b === here);
}

/* Throttled on a CLOCK, not requestAnimationFrame: rAF does not fire in a
 * background tab, and a guard on it would latch on the first scroll and freeze
 * the marker for the rest of the session (§4.2j). */
let creditMarkAt = 0;
function onCreditsScroll() {
  updateCreditsJump();
  const now = Date.now();
  if (now - creditMarkAt < 60) return;
  creditMarkAt = now;
  markCreditSection();
}

function updateCreditsJump() { updateJumpFor("cv-main", "cvjump"); }

function jumpCredits(dir) {
  const host = $("cv-main");
  if (!host) return;
  // Instant, for the same reason as the chat and the shell: animating thousands
  // of pixels is a wait, not a shortcut.
  host.scrollTop = dir < 0 ? 0 : host.scrollHeight;
  updateCreditsJump();
  markCreditSection();
}

/* ---------------------------- Markdown in the Preview ----------------------------
 * A .md or .markdown file opened in PREVIEW is drawn HERE, by the app page, not by the frame: the preview server sends
 * it as octet-stream and the frame shows nothing. The text comes through the editor's own file read, so the same folder
 * walls and text cap apply, and it is drawn with createElement and textContent only: nothing from the file reaches
 * innerHTML, an attribute that takes a URL or code (href, src, style, on*), or eval. Raw HTML, comments and anything this
 * reader does not know stay plain text. A link is underlined words, never followed (a web address is shown beside them
 * so it can be read and copied); a picture is never loaded into this page: a picture inside the folder is a button
 * that opens it in the Preview behind the Preview's own walls, a web one is text.
 *
 * Written beside the CREDITS reader, not inside it: CREDITS reads `#` as the page title and `##` as cards, drops rules
 * and comments, and knows no numbered lists, tables or links. Sharing one reader would have changed how CREDITS draws.
 *
 * Every branch of mdBlocks moves `i` forward, so no line, however odd, can stop the loop (the CREDITS reader once hung
 * on a line of only "-"). Every inline pattern stops at the next marker character or a fixed length, so a long line
 * costs one pass (an unbounded scan from each "![" or each backtick grew with the square of the line). And a page
 * holds at most MD_MAX_NODES elements and text pieces: past that the drawing ends with a plain line saying so, so a
 * file nobody has thought of yet cannot stop the page either (a 15 KB table once asked for nine million cells). */
const MD_MAX_NODES = 20000;
let mdLeft = Infinity;   // what the page being drawn may still add; Infinity outside mdDraw
function mdEl(tag, cls, text) {
  mdLeft--;
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
/** An address as shown beside a link or on a picture: whole, unless it is very long (a data: picture). */
function mdText(s) { mdLeft--; return document.createTextNode(s); }
function mdShort(s) { s = String(s); return s.length > 200 ? s.slice(0, 199) + "…" : s; }
function mdFence(l) { return /^ {0,3}(`{3,}|~{3,})/.exec(l); }
function mdHeading(l) { return /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(l); }
/** A rule: three or more of one of - * _ with only spaces between. Counted by hand, not with a repeated regex group: a
 *  line of a million "- " overflowed the regex engine's stack. */
function mdIsRule(l) {
  if (!/^ {0,3}[-*_]/.test(l)) return false;
  const s = l.replace(/[ \t]/g, "");
  if (s.length < 3) return false;
  for (let k = 1; k < s.length; k++) if (s[k] !== s[0]) return false;
  return true;
}
function mdIsQuote(l) { return /^ {0,3}>/.test(l); }
function mdItem(l) { return /^( *)([-*+]|\d{1,9}[.)])[ \t]+(\S.*)$/.exec(l); }
/** A table's second line, "|---|:--:|": every cell dashes with an optional colon at each end (cell by cell, for the same
 *  reason as mdIsRule). */
function mdIsTableSep(l) {
  if (!l.includes("|") || !l.includes("-") || /^ {4}/.test(l)) return false;
  return mdCells(l).every((c) => /^:?-+:?$/.test(c));
}
function mdIsTable(l, next) { return l.includes("|") && typeof next === "string" && mdIsTableSep(next); }
/** Whether this line starts a block of its own, and so ends a paragraph or a list item's text. */
function mdStarts(l, next) {
  const it = mdItem(l);
  return !!mdFence(l) || !!mdHeading(l) || mdIsRule(l) || mdIsQuote(l) || (!!it && it[1].length <= 3) || mdIsTable(l, next);
}
/** One row of a pipe table as its cells; `\|` is a pipe inside a cell. */
function mdCells(l) {
  let s = l.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out = [];
  let cur = "";
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\" && s[k + 1] === "|") { cur += "|"; k++; continue; }
    if (s[k] === "|") { out.push(cur.trim()); cur = ""; continue; }
    cur += s[k];
  }
  out.push(cur.trim());
  return out;
}
/** A picture's path, made a path in the folder from the Markdown file's own folder; null when it is not one (it steps
 *  above the folder, or names nothing). The Preview's server still applies every wall to whatever this returns. */
function mdResolve(base, src) {
  let p = String(src).split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch (_e) { /* left as written */ }
  p = p.replace(/\\/g, "/");
  if (!p.trim()) return null;
  const parts = p.startsWith("/") ? [] : String(base || "").split("/").slice(0, -1);
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return null; parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}
function mdPicture(alt, src, ctx) {
  const web = /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//");
  const rel = web ? null : mdResolve(ctx.rel, src);
  const words = alt.trim() || "picture";
  if (rel === null) {
    const s = mdEl("span", "mdv-pic off");
    s.appendChild(mdEl("i", "", "picture"));
    s.appendChild(mdText(words + " · " + mdShort(src) + " · not loaded"));
    s.title = "A picture from outside the folder is not loaded here.";
    return s;
  }
  const b = mdEl("button", "mdv-pic");
  b.type = "button";
  b.appendChild(mdEl("i", "", "picture"));
  b.appendChild(mdText(words + " · " + rel + " · open in Preview →"));
  b.title = "Open " + rel + " in the Preview";
  b.onclick = () => { if (AT() === ctx.t) openPreviewAt(ctx.t, rel); };
  return b;
}
/** Inline marks as nodes: code words, bold, italic, links, pictures, web addresses, backslash escapes. Everything else,
 *  raw HTML included, is text. `depth` bounds the nesting of marks inside marks. No lookbehind (see below). */
function mdInline(text, into, ctx, depth) {
  if (depth > 3) { into.appendChild(mdText(text)); return; }
  const re = /\\([!-/:-@[-`{-~])|(`{1,32})([^`]+)\2(?!`)|!\[([^[\]]{0,300})\]\(\s*([^()\s]{1,2000})(?:\s+(?:"[^"]{0,300}"|'[^']{0,300}'))?\s*\)|\[(!\[[^[\]]{0,300}\]\([^()\s]{0,2000}\)|[^[\]]{1,1000})\]\(\s*([^()\s]{0,2000})(?:\s+(?:"[^"]{0,300}"|'[^']{0,300}'))?\s*\)|\*\*([^*]+)\*\*|__([^_]+)__(?![A-Za-z0-9_])|\*([^*\s](?:[^*]*[^*\s])?)\*|_([^_\s](?:[^_]*[^_\s])?)_(?![A-Za-z0-9_])|<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>]+)/gi;
  let last = 0, m;
  while (mdLeft > 0 && (m = re.exec(text)) !== null) {
    // An underscore mark inside a word (snake_case) is not a mark. Checked here, not with a lookbehind: WebKitGTK
    // before 2.40 cannot parse one, and the whole file would not load in the desktop window.
    if ((m[9] !== undefined || m[11] !== undefined) && m.index > 0 && /[A-Za-z0-9_]/.test(text[m.index - 1])) { re.lastIndex = m.index + 1; continue; }
    let end = re.lastIndex;
    if (m[13] !== undefined) {
      // A web address in running text gives back the punctuation that ends its sentence.
      const url = m[13].replace(/[.,;:!?'")\]]+$/, "");
      if (!url.length) continue;
      end = m.index + url.length;
      m[13] = url;
    }
    if (m.index > last) into.appendChild(mdText(text.slice(last, m.index)));
    if (m[1] !== undefined) into.appendChild(mdText(m[1]));
    else if (m[2] !== undefined) into.appendChild(mdEl("code", "inline", m[3]));
    else if (m[5] !== undefined) into.appendChild(mdPicture(m[4], m[5], ctx));
    else if (m[6] !== undefined) {
      const w = mdEl("span", "mdv-link");
      mdInline(m[6], w, ctx, depth + 1);
      into.appendChild(w);
      if (/^https?:\/\//i.test(m[7])) into.appendChild(mdEl("span", "mdv-to", mdShort(m[7])));
    } else if (m[8] !== undefined || m[9] !== undefined) {
      const b = mdEl("b"); mdInline(m[8] !== undefined ? m[8] : m[9], b, ctx, depth + 1); into.appendChild(b);
    } else if (m[10] !== undefined || m[11] !== undefined) {
      const it = mdEl("i"); mdInline(m[10] !== undefined ? m[10] : m[11], it, ctx, depth + 1); into.appendChild(it);
    } else into.appendChild(mdEl("span", "mdv-url", mdShort(m[12] !== undefined ? m[12] : m[13])));
    last = end;
    re.lastIndex = end;
  }
  if (last < text.length && mdLeft > 0) into.appendChild(mdText(text.slice(last)));
}
/** A list from line i: its items, and under each item at most one more level (deeper items join that level). */
function mdList(lines, i, ctx, into) {
  const first = mdItem(lines[i]);
  const ordered = /\d/.test(first[2]);
  const items = [];
  let cur = null;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      // A blank line ends the list unless what follows is another item of it, or text indented under the last item.
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const nx = j < lines.length ? mdItem(lines[j]) : null;
      const under = j < lines.length && cur && /^ */.exec(lines[j])[0].length >= cur.offset;
      const sibling = nx && nx[1].length <= 3 && /\d/.test(nx[2]) === ordered;
      if (under || sibling) { i = j; continue; }
      break;
    }
    if (mdIsRule(l)) break;   // "* * *" is a rule, not an item
    const m = mdItem(l);
    if (m && cur && m[1].length >= cur.offset) {
      const kind = /\d/.test(m[2]);
      let sub = cur.subs[cur.subs.length - 1];
      if (!sub || sub.ordered !== kind) { sub = { ordered: kind, start: parseInt(m[2], 10), items: [] }; cur.subs.push(sub); }
      sub.items.push([m[3]]);
      i++;
      continue;
    }
    if (m && m[1].length <= 3) {
      if (/\d/.test(m[2]) !== ordered) break;
      cur = { text: [m[3]], subs: [], offset: m[0].length - m[3].length, start: parseInt(m[2], 10) };
      items.push(cur);
      i++;
      continue;
    }
    if (mdStarts(l, lines[i + 1]) && !/^\s/.test(l)) break;
    // Text that carries on the last item (indented, or a lazy continuation line).
    const sub = cur.subs[cur.subs.length - 1];
    if (sub && /^ */.exec(l)[0].length >= cur.offset) sub.items[sub.items.length - 1].push(l.trim());
    else cur.text.push(l.trim());
    i++;
  }
  const draw = (isOrdered, start, list) => {
    const el = mdEl(isOrdered ? "ol" : "ul", "mdv-list");
    if (isOrdered && start !== 1 && start < 1e9) el.start = start;
    for (const it of list) {
      if (mdLeft <= 0) break;
      const li = mdEl("li");
      mdInline((it.text || it).join(" "), li, ctx, 0);
      for (const s of it.subs || []) li.appendChild(draw(s.ordered, s.start, s.items));
      el.appendChild(li);
    }
    return el;
  };
  into.appendChild(draw(ordered, items.length ? items[0].start : 1, items));
  return i;
}
/** The blocks of `lines`, drawn into `into`. `depth` counts quotes inside quotes. */
function mdBlocks(lines, ctx, depth, into) {
  let i = 0;
  while (i < lines.length && mdLeft > 0) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const f = mdFence(l);
    if (f) {
      const mark = f[1], buf = [];
      i++;
      while (i < lines.length) {
        const c = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (c && c[1][0] === mark[0] && c[1].length >= mark.length) { i++; break; }
        buf.push(lines[i]); i++;
      }
      into.appendChild(mdEl("pre", "mdv-pre", buf.join("\n")));
      continue;
    }
    const h = mdHeading(l);
    if (h) {
      const el = mdEl("h" + h[1].length, "mdv-h" + h[1].length);
      mdInline((h[2] || "").replace(/[ \t]+#+[ \t]*$/, "").replace(/^#+[ \t]*$/, "").trim(), el, ctx, 0);
      into.appendChild(el);
      i++;
      continue;
    }
    if (mdIsRule(l)) { into.appendChild(mdEl("hr", "mdv-rule")); i++; continue; }
    if (mdIsQuote(l)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() && (mdIsQuote(lines[i]) || !mdStarts(lines[i], lines[i + 1]))) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, "")); i++;
      }
      const q = mdEl("blockquote", "mdv-quote");
      if (depth < 8) mdBlocks(inner, ctx, depth + 1, q);
      else q.appendChild(mdEl("p", "mdv-p", inner.join(" ")));
      into.appendChild(q);
      continue;
    }
    const it = mdItem(l);
    if (it && it[1].length <= 3) { i = mdList(lines, i, ctx, into); continue; }
    if (mdIsTable(l, lines[i + 1])) {
      const head = mdCells(l), cols = head.length;
      const wrap = mdEl("div", "mdv-table"), table = mdEl("table"), thead = mdEl("thead"), tbody = mdEl("tbody");
      const row = (cells, tag) => {
        const tr = mdEl("tr");
        for (let k = 0; k < cols && mdLeft > 0; k++) { const c = mdEl(tag); mdInline(cells[k] || "", c, ctx, 0); tr.appendChild(c); }
        return tr;
      };
      thead.appendChild(row(head, "th"));
      i += 2;
      while (i < lines.length && mdLeft > 0 && lines[i].trim() && lines[i].includes("|") && !mdFence(lines[i])) { tbody.appendChild(row(mdCells(lines[i]), "td")); i++; }
      table.appendChild(thead); table.appendChild(tbody); wrap.appendChild(table);
      into.appendChild(wrap);
      continue;
    }
    // A paragraph: this line whatever it looks like (every block above has passed on it), then the lines after it up
    // to a blank line or the start of another block.
    const para = [l.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !mdStarts(lines[i], lines[i + 1])) { para.push(lines[i].trim()); i++; }
    const p = mdEl("p", "mdv-p");
    mdInline(para.join(" "), p, ctx, 0);
    into.appendChild(p);
  }
}
/** A Markdown file's text as a formatted page; ctx = { t, rel }: the project tab and the file's path in its folder. */
function mdDraw(text, ctx) {
  mdLeft = MD_MAX_NODES;
  try {
    const page = mdEl("div", "mdv-in");
    mdBlocks(String(text || "").replace(/\r\n?/g, "\n").split("\n"), ctx, 0, page);
    if (mdLeft <= 0) page.appendChild(mdEl("p", "mdv-cut", "The rest is not drawn; open it in the editor."));
    return page;
  } finally { mdLeft = Infinity; }
}

/* ---------------------------- skills ----------------------------
 * The same shape as the PROJECT RULES box: a textarea that saves itself as you
 * type. Reusing that pattern rather than inventing a second one, because it
 * already solved the parts that are easy to get wrong — debounced writes, a
 * growing box, and never clobbering what the operator is in the middle of
 * typing. The files stay plain .md; this only saves you opening a folder. */
let skillList = [], skillOpen = null, skillTimer = null;
/** The SKILLS rail button's glyph, worn by every skill card (v12.18) the way the
 *  PROJECTS glyph is worn by every folder row. Static markup, never model text. */
const IC_SKILL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H18v14H6.5A1.5 1.5 0 0 0 5 18.5z"/><path d="M5 18.5A1.5 1.5 0 0 0 6.5 20H18"/><path d="M9 7.5h5M9 11h3"/></svg>';

async function refreshSkills() {
  const r = await api("/api/skills");
  skillList = (r.data && r.data.skills) || [];
  // A skill the operator deleted must not stay open in the editor.
  if (skillOpen && !skillList.some((s) => s.name === skillOpen)) skillOpen = null;
  renderSkills();
  // v12.85: the university's books are the skills, so a skill made, renamed or deleted is on (or off) its case at once.
  if (typeof ppRefresh === "function") ppRefresh();
}

function renderSkills() {
  const host = $("skill-list");
  host.textContent = "";
  if (!skillList.length) {
    const e = document.createElement("div");
    e.className = "empty";
    // v12.46: what a skill is, and that it is an .md file, is in the panel's ? now.
    e.textContent = "No skills yet.";
    host.appendChild(e);
  }
  // The folder card (v12.18, the operator's request): the row RECENT and FOLDERS
  // draw, wearing the SKILLS rail glyph where a folder wears its own, the first
  // line where a folder shows its path, and the accent edge on the one open.
  for (const s of skillList) {
    const row = document.createElement("div");
    row.className = "recent" + (s.name === skillOpen ? " active" : "");
    const ic = document.createElement("span");
    ic.className = "ric"; ic.innerHTML = IC_SKILL;       // static markup, never model text (§3)
    const rn = document.createElement("div");
    rn.className = "rn";
    const nm = document.createElement("div");
    nm.className = "rname"; nm.textContent = s.name;     // textContent: it is a filename
    const meta = document.createElement("div");
    meta.className = "rpath"; meta.textContent = s.description;
    rn.appendChild(nm); rn.appendChild(meta);
    const acts = document.createElement("span");
    acts.className = "racts";
    const ren = document.createElement("button");
    ren.className = "ract ic"; ren.type = "button"; ren.appendChild(uiIcon("pencil"));
    ren.title = "Rename this skill";
    ren.setAttribute("aria-label", "Rename " + s.name);
    ren.onclick = (e) => { e.stopPropagation(); renameSkill(s.name).catch(oops); };
    acts.appendChild(ren);
    row.appendChild(ic); row.appendChild(rn); row.appendChild(acts);
    focusRow(row).onclick = () => openSkill(s.name);
    row.title = "Edit this skill";
    host.appendChild(row);
  }
  const ed = $("skill-editor");
  ed.classList.toggle("hidden", !skillOpen);
  if (skillOpen) {
    const s = skillList.find((x) => x.name === skillOpen);
    $("skill-editing").textContent = skillOpen + ".md";
    // Only refill when it changed underneath: overwriting the box while the
    // operator is typing in it is the bug this guard exists for.
    if ($("skill-body").value !== (s ? s.body : "")) $("skill-body").value = s ? s.body : "";
    initSkillGrip();
    growSkillBox();
  }
}

function openSkill(name) {
  // v12.75 (review g7 H3): the last 600 ms of typing is still waiting on the pause. Opening a skill dropped it: the box was
  // refilled from the older copy, and the timer then wrote whatever the box held under the skill that was open by then.
  // The text is written now, under the skill it was typed in (saveSkill reads the open skill and the box before it first
  // waits), and the timer is cleared so nothing is written twice or under the other name.
  if (skillTimer) {
    clearTimeout(skillTimer);
    skillTimer = null;
    saveSkill().catch(oops);
  }
  skillOpen = name; $("skill-status").textContent = ""; renderSkills();
}

async function newSkill() {
  const raw = await prompitPrompt("NEW SKILL", "A short name. It becomes the filename.", "my-skill");
  if (raw === null) return;
  const name = String(raw).trim().replace(/\.md$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    prompitAlert("A skill name must start with a letter or number, and contain only letters, numbers, dots, dashes or underscores.");
    return;
  }
  if (skillList.some((s) => s.name === name)) { openSkill(name); return; }
  const r = await post("/api/skills/save", {
    name,
    body: "One line saying what this is for.\n\nThen the instructions.\n",
  });
  if (r.data.error) { prompitAlert(r.data.error); return; }
  await refreshSkills();
  openSkill(name);
  $("skill-body").focus();
}

function onSkillInput() {
  growSkillBox();
  $("skill-status").textContent = "saving…";
  // v12.75 (review g7 H3): the copy of the open skill follows the box as it is typed, because renderSkills fills the box
  // from that copy whenever the two differ. Set only when a save came back (to the text that save SENT), it was older than
  // the box for as long as the person kept typing, and the next redraw wrote the older text over the newer.
  const cur = skillList.find((x) => x.name === skillOpen);
  if (cur) cur.body = $("skill-body").value;
  if (skillTimer) clearTimeout(skillTimer);
  // Debounced, like the rules box: a write per keystroke would rewrite the file
  // hundreds of times a minute.
  skillTimer = setTimeout(saveSkill, 600);
}

/** The save in flight, so a rename can wait for it (v12.18). */
let skillPosting = null;

/** @returns true once the open skill is on disk as it stands in the box. */
async function saveSkill() {
  // v12.75 (review g7 H3): whoever calls this has taken the pause that was waiting (the timer itself, or a caller that
  // cleared it), so nothing is pending now. The id was never reset after the timer fired, which made "is text waiting?"
  // unanswerable for openSkill.
  skillTimer = null;
  if (!skillOpen) return false;
  const name = skillOpen, body = $("skill-body").value;
  try {
    const req = post("/api/skills/save", { name, body });
    skillPosting = req.catch(() => {});
    const r = await req;
    if (r.data.error) { $("skill-status").textContent = r.data.error; return false; }
    // Said only when it is still true: another skill may be open now, or more may have been typed since (then "saving…"
    // stays until that text is written).
    if (skillOpen === name && $("skill-body").value === body) $("skill-status").textContent = "saved";
    const s = skillList.find((x) => x.name === name);
    if (s) {
      // v12.75 (review g7 H3): s.body is NOT set to the text that was sent. The copy follows the box (onSkillInput), and
      // writing the sent text back put an older text over whatever was typed while the save was in flight.
      s.description = (body.split("\n").find((l) => l.trim().length) || "").replace(/^#{1,6}\s*/, "").slice(0, 100);
      renderSkills();
    }
    return true;
  } catch (e) { $("skill-status").textContent = String(e && e.message ? e.message : e); return false; }
}

/** SAVE (v12.18): now, instead of when the typing pauses. Saving as you type
 *  stays (the operator's choice), so this is the same write, sooner. */
async function saveSkillNow() {
  if (skillTimer) { clearTimeout(skillTimer); skillTimer = null; }
  await saveSkill();
}

/** Rename a skill (v12.18), from the pencil on its card. The open skill is written
 *  under the OLD name first, after any save already in flight: left pending,
 *  either would land under the old name after the rename and bring it back,
 *  and a refresh would fill the box from the renamed file without the latest
 *  text. A save that fails stops the rename, so the box is never what is lost. */
async function renameSkill(name) {
  const raw = await prompitPrompt("RENAME SKILL", "The new name. It becomes the filename.", name, "RENAME");
  if (raw === null) return;
  const to = String(raw).trim().replace(/\.md$/i, "");
  if (!to || to === name) return;
  if (skillOpen === name) {
    if (skillTimer) { clearTimeout(skillTimer); skillTimer = null; }
    if (skillPosting) await skillPosting;
    if (!await saveSkill()) { prompitAlert("“" + name + "” could not be saved, so it was not renamed. Your text is still in the box."); return; }
  }
  const r = await post("/api/skills/rename", { from: name, to });
  if (r.data.error) { prompitAlert(r.data.error); return; }
  if (skillOpen === name) skillOpen = to;
  await refreshSkills();
}

async function deleteSkill() {
  if (!skillOpen) return;
  const name = skillOpen;
  if (!await prompitConfirm("DELETE SKILL", `Delete “${name}”?\n\nThe .md file is removed from disk.`, "DELETE", true)) return;
  if (skillTimer) { clearTimeout(skillTimer); skillTimer = null; }   // do not resurrect it
  const r = await post("/api/skills/delete", { name });
  if (r.data.error) { prompitAlert(r.data.error); return; }
  skillOpen = null;
  await refreshSkills();
}

function revealSkills() { post("/api/skills/reveal", {}).catch(oops); }

/** Height the operator dragged to, or 0 while PROMPIT is still choosing it.
 *  Once they have sized the box themselves, auto-grow stops fighting them —
 *  the same rule as everywhere else here: a value somebody set wins. */
let skillDragHeight = 0;

/** Grows with the text, but only until it is dragged. Measured while VISIBLE:
 *  scrollHeight is 0 for a hidden box, and measuring it there brings the box
 *  back one line tall. */
function growSkillBox() {
  const el = $("skill-body");
  if (!el || el.offsetParent === null) return;
  if (skillDragHeight) { el.style.height = skillDragHeight + "px"; el.style.overflowY = "auto"; return; }
  el.style.height = "auto";
  const max = Math.round(window.innerHeight * 0.45);
  el.style.height = Math.min(el.scrollHeight, max) + "px";
  el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
}

/* Dragging the bar under the box. Pointer events rather than mouse events so a
   trackpad or a touchscreen works, and with capture so the drag survives the
   pointer leaving the 12px bar — which it will, immediately. */
function initSkillGrip() {
  const grip = $("skill-grip"), box = $("skill-body");
  if (!grip || !box || grip.dataset.wired) return;
  grip.dataset.wired = "1";
  // Our own flag, not hasPointerCapture: capture is a nicety that can quietly
  // fail, and a drag that silently does nothing is worse than one without it.
  let dragId = -1, startY = 0, startH = 0;
  grip.addEventListener("pointerdown", (e) => {
    dragId = e.pointerId;
    startY = e.clientY;
    startH = box.getBoundingClientRect().height;
    try { grip.setPointerCapture(e.pointerId); } catch { /* keeps working without it */ }
    grip.parentElement.classList.add("dragging");
    e.preventDefault();                       // no text selection while dragging
  });
  grip.addEventListener("pointermove", (e) => {
    if (e.pointerId !== dragId) return;
    // Floor at a usable size and ceiling at the viewport, so it can be neither
    // dragged shut nor dragged past the panel.
    const h = Math.max(90, Math.min(startH + (e.clientY - startY), window.innerHeight - 160));
    skillDragHeight = Math.round(h);
    box.style.height = skillDragHeight + "px";
    box.style.overflowY = "auto";
  });
  const end = (e) => {
    if (e.pointerId !== dragId) return;
    dragId = -1;
    try { grip.releasePointerCapture(e.pointerId); } catch { /* never captured */ }
    grip.parentElement.classList.remove("dragging");
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
}

