<p align="center"><img src="docs/images/logo.svg" width="72" height="72" alt="PROMPIT logo"></p>

<h1 align="center">PROMPIT</h1>

<p align="center">On-device, always-on/wake-on-demand local AI agent.</p>

<p align="center">
  <img src="docs/images/badges/license.svg" height="22" alt="license: AGPL-3.0">
  <img src="docs/images/badges/platforms.svg" height="22" alt="platforms: Windows, Linux">
</p>

<p align="center">
  <img src="docs/images/pep-void.png" width="49%" alt="Pep mode in the Void theme, chatting with a local model about a project">
  <img src="docs/images/pep-neutral.png" width="49%" alt="Pep mode in the Neutral theme">
</p>

## Modes

| | Mode | What it does |
|:-:|---|---|
| <img src="docs/images/modes/pep.svg" width="28" alt=""> | **Pep** | Chat about a project. The model reads your files and writes changes back to them. |
| <img src="docs/images/modes/pump.svg" width="28" alt=""> | **Pump** | Give it a task and let it work on its own, inside a sandbox, within the time and token budget you set. |
| <img src="docs/images/modes/prop.svg" width="28" alt=""> | **Prop** | An assistant with its own restricted account. It takes tasks and reports back on Discord, Telegram, Slack or email. |
| <img src="docs/images/modes/cli.svg" width="28" alt=""> | **Pipe** | Run your own command-line AI tool in the built-in terminal. |

Optional local models add images, video, speech, routing and search.

<p align="center">
  <img src="docs/images/engine-void.png" width="49%" alt="The engine panel in the Void theme: llama.cpp running a local model, with its memory estimate and settings">
  <img src="docs/images/engine-neutral.png" width="49%" alt="The engine panel in the Neutral theme">
</p>

## Engines

| Engine | Runs on | Status |
|---|---|---|
| llama.cpp | Windows, Linux | Main engine. Stable, widely adopted |
| vLLM | Linux | Stable. Runs parallel jobs |
| Pro-Strata | Linux | Early. For running larger MoE models on limited hardware |

## How it works

```mermaid
flowchart LR
  you(["You"])
  subgraph pc["Your computer"]
    direction LR
    app["Prompit<br/>reachable only from this PC"]
    model["Local AI models<br/>llama.cpp, vLLM, Pro-Strata"]
    box["Sandbox<br/>no shell, no network"]
    files[("Your project files")]
    app <-->|prompt and reply| model
    app -->|writes and scripts| box
    box --> files
  end
  phone["Your phone<br/>Discord, Telegram, Slack, email"]
  you -->|prompt or task| app
  app -.->|optional Prop updates| phone
  classDef core fill:#0d2a19,stroke:#1fe86a,color:#e8fff0,stroke-width:2px
  classDef plain fill:#14181b,stroke:#6b7780,color:#e4e8eb
  classDef ext fill:#14181b,stroke:#6b7780,color:#e4e8eb,stroke-dasharray:4 3
  class app core
  class model,box,files plain
  class you,phone ext
  style pc fill:transparent,stroke:#3a434a,color:#97a1a9
```

## Privacy and safety

- Everything runs on your computer, with no account and no telemetry. Data leaves it only when you choose: Prop's messages to your phone, or an online tool you run in Pipe mode.
- Prompit can only be reached from your own machine, and each launch uses a new key.
- In Pump and Prop, everything the model writes or runs goes through a layered sandbox. In Pep, every write passes the same path checks and the project's PROMPIT.md fences.
- Releases are signed, and Prompit checks its own files every time it starts.
- The server uses no third-party code. The page bundles one library, xterm.js, for the terminal.

## Getting started

**Windows.** Install [Deno](https://docs.deno.com/runtime/getting_started/installation/) and [llama.cpp](https://github.com/ggml-org/llama.cpp/releases). Download the release, unzip it and double-click `prompit.bat`.

<img src="docs/images/platforms/linux.svg" width="16" height="16" alt=""> **Linux.** Install [Deno](https://docs.deno.com/runtime/getting_started/installation/), [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) and [bubblewrap](https://github.com/containers/bubblewrap) (`sudo apt install bubblewrap` on Ubuntu or Debian), then run:

```sh
tar -xzf prompit-linux.tar.gz
cd prompit && ./prompit.sh
```

To use the vLLM engine, also install [vLLM](https://docs.vllm.ai/en/latest/getting_started/installation/gpu/).

<img src="docs/images/platforms/handheld.svg" width="16" height="16" alt=""> **Steam Deck.** Use the Linux release and open Prompit in the browser.

To confirm a download is genuine, run `deno run --allow-read prompit_sign.ts verify .` in its folder. It should print OK and the key `d7b6-88d9-6287-b467-443d-d340-679e-6a38`; any other key means someone else signed that copy. The full guide is [the user manual](prompit/PROMPIT_MANUAL.md).

## Status

Open beta. Windows and Linux supported.

## Contributing

Bug reports are welcome as issues. Pull requests are not accepted yet.

## License

AGPL-3.0-only. The PROMPIT name and logo are not covered by the license.
