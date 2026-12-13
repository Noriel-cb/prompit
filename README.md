<p align="center"><img src="docs/images/logo.svg" width="96" height="96" alt="PROMPIT logo"></p>

<h1 align="center">PROMPIT</h1>

<p align="center"><b>On-device, always-on/wake-on-demand local AI agent.</b><br>
Your models, your files, your computer. No account, no telemetry.</p>

<p align="center">
  <img src="docs/images/badges/license.svg" height="22" alt="license: AGPL-3.0">
  <img src="docs/images/badges/platforms.svg" height="22" alt="platforms: Windows, Linux">
</p>

<p align="center">
  <a href="https://prompitai.com/"><b>Website</b></a> ·
  <a href="https://discord.gg/BJvukGktN"><b>Discord</b></a> ·
  <a href="#getting-started">Get started</a> ·
  <a href="prompit/PROMPIT_MANUAL.md">Manual</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="prompit/PORTING.md">Port an engine</a>
</p>

<p align="center">
  <img src="docs/images/pep-void.png" width="49%" alt="Pep mode in the Void theme, chatting with a local model about a project">
  <img src="docs/images/pep-neutral.png" width="49%" alt="Pep mode in the Neutral theme">
</p>

---

## Four modes, one app

| | Mode | What it does |
|:-:|---|---|
| <img src="docs/images/modes/pep.svg" width="28" alt=""> | **Pep** | Chat about a project. Reads, patches, inspects files and PDFs, records pages, runs sandboxed scripts and compacts long chats. |
| <img src="docs/images/modes/pump.svg" width="28" alt=""> | **Pump** | Give it a task to work on its own in a sandbox—code, documents, PDFs, images, audio and video—within your time and token budget. |
| <img src="docs/images/modes/prop.svg" width="28" alt=""> | **Prop** | An assistant with its own restricted account. It takes tasks, schedules reminders, and sends replies and files on Discord, Telegram, Slack or email. |
| <img src="docs/images/modes/cli.svg" width="28" alt=""> | **Pipe** | Run your own command-line AI tool in the built-in terminal. |

Optional local models add images, video, speech, routing and search.

## Compaction vs. handoff

**Compaction** (used in Pep) folds older turns into a running summary so the conversation stays continuous—suited for long context (`>64k`). **Handoff** (used in Pump and Prop) drops the transcript at **HANDOFF AT** and starts a fresh cycle from your goal, the current files and a short note (done, next, learned, blocked)—best suited for a lower context budget (`<64k`).

<p align="center">
  <img src="docs/images/handoff.svg" width="100%" alt="Compaction compared with handoff: with compaction a summary grows and the room left for work shrinks; with a handoff each cycle starts from the goal, a short note and the re-read files, so the room for work stays the same while finished work piles up on disk">
</p>

## How it works

In Pump and Prop, everything the model writes or runs stays inside layered walls, and every action lands in a hash-chained audit log. Three refusals at the boundary stop the run, and the alert can reach your phone.

<p align="center">
  <img src="docs/images/sandbox-demo.gif" width="100%" alt="The sandbox: the model's code reads, writes, searches and runs inside nested walls; three refused attempts stop the run and an alert reaches a phone">
</p>

The walls shown are the Windows ones. On Linux, bubblewrap is the wall around Deno's permissions; the Low-integrity token and Job Object are Windows only.

## Promport

Promport draws your Prompit as a small city. Every building is one of your folders, everything running moves, and every click opens the real panel.

<p align="center">
  <img src="docs/images/promport-demo.gif" width="100%" alt="Promport: the city view, then inside a Prop's house as it runs the tests, patches a file and gets them passing">
</p>

## Engines

<p align="center">
  <img src="docs/images/engine-void.png" width="49%" alt="The engine panel in the Void theme: llama.cpp running a local model, with its memory estimate and settings">
  <img src="docs/images/engine-neutral.png" width="49%" alt="The engine panel in the Neutral theme">
</p>

| Engine | Runs on | Status |
|---|---|---|
| **[llama.cpp](https://github.com/ggml-org/llama.cpp)** | Windows, Linux | Main engine. Stable, widely adopted |
| **[vLLM](https://github.com/vllm-project/vllm)** | Linux | Stable. Runs parallel jobs |
| **[Pro-Strata](https://github.com/Noriel-cb/Pro-Strata)** | Windows, Linux | Early. For running larger MoE models on limited hardware |

Pictures and video come from a separate program, set up beside your text model:

| Program | Runs on | Makes | Status |
|---|---|---|---|
| **sd-cli** ([stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)) | Windows, Linux | Pictures and video, in Pump and Prop | Early. Pictures tried with Qwen-Image; video not yet run through Prompit with a real sd-cli |

Want another engine? [Porting an engine to PROMPIT](prompit/PORTING.md) says what PROMPIT asks of one.

## Privacy and safety

- **Stays on your computer.** No account and no telemetry. Data leaves it only when you choose: Prop's messages to your phone, or an online tool you run in Pipe mode.
- **Reachable only from your machine.** Each launch uses a new key.
- **Sandboxed work.** In Pump and Prop, everything the model writes or runs goes through a layered sandbox. In Pep, every write passes the same path checks and the project's PROMPIT.md fences.
- **Signed releases.** Prompit checks its own files every time it starts.
- **No third-party server code.** The page bundles two libraries: xterm.js for the terminal and PDF.js for viewing PDFs.

Found a security problem? Please report it privately, as [SECURITY.md](SECURITY.md) explains.

## Getting started

| | Windows | <img src="docs/images/platforms/linux.svg" width="16" height="16" alt=""> Linux | <img src="docs/images/platforms/handheld.svg" width="16" height="16" alt=""> Steam Deck |
|---|---|---|---|
| **Install** | [Deno](https://docs.deno.com/runtime/getting_started/installation/), [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) | [Deno](https://docs.deno.com/runtime/getting_started/installation/), [llama.cpp](https://github.com/ggml-org/llama.cpp/releases), [bubblewrap](https://github.com/containers/bubblewrap)&nbsp;¹ | Same as Linux |
| **Download** | The release, then unzip it | The release, then `tar -xzf prompit-linux.tar.gz` | The Linux release |
| **Start** | Double-click `prompit.bat` | `cd prompit && ./prompit.sh` | Same as Linux, then open Prompit in the browser |

¹ `sudo apt install bubblewrap` on Ubuntu or Debian.

**Optional extras**

- **Pictures and video** (Windows, Linux): install `sd-cli` from [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp). The [user manual](prompit/PROMPIT_MANUAL.md) lists where Prompit looks for it and which models work.
- **vLLM engine** (Linux): also install [vLLM](https://docs.vllm.ai/en/latest/getting_started/installation/gpu/).

**Check your download.** Run this in the release folder:

```sh
deno run --allow-read prompit_sign.ts verify .
```

It should print OK and the key `d7b6-88d9-6287-b467-443d-d340-679e-6a38`, the PROMPIT release key. If it shows a different key, the copy is not an official release; download it again from the Releases page.

## Status

Windows and Linux supported.

## Contributing

Have a PR? Submit it. Attach tests/demos with it. If I like it, I'll merge it, so we can Prompit.

## License

AGPL-3.0-only. The PROMPIT name and logo are not covered by the license.

<p align="center"><a href="https://prompitai.com/">prompitai.com</a> · <a href="https://discord.gg/BJvukGktN">Discord</a></p>
