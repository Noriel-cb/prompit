# Porting an engine to PROMPIT

This guide is for anyone, person or agent, who wants PROMPIT to run an inference engine it does not ship with. It
states what PROMPIT asks of an engine. How an engine works inside is up to you.

It was last checked against **PROMPIT v0.2.0**. It names symbols and tests, never line numbers. It is updated with
every change to PROMPIT that alters what it says. If this file and the code ever disagree, the code is right: fix
this file in the same change.

---

## 1. Before you start: what PROMPIT will not do

- **There is no "any OpenAI-compatible server" setting.** It was removed. PROMPIT runs exactly three kinds of text
  engine (`ENGINE_PROVIDERS` in `prompit_state.ts`): `local` (llama.cpp), `strata` (Pro-Strata) and `vllm`. Your
  engine has to come in through one of those three doors (section 2), or be a fourth kind added to PROMPIT's code
  (section 8).
- **PROMPIT starts and stops the engine itself.** It runs on `127.0.0.1` only, on the engine port (8080 by default,
  ENGINE PORT in the settings). If the port is taken, START refuses and tells the user what holds it. It never adopts
  a server it did not start.
- **A server you start by hand on the engine port is not a door.** PROMPIT sends it no key and warns on every run that
  it cannot verify what is listening.
- **The engine is never told to download anything.** Every model file is a local file the user picked.
- **PROMPIT's own engine Download is for upstream llama.cpp only.** It fetches one build pinned by size and SHA-256
  in signed code (`prompit_enginecatalog.ts`). A port is never fetched: the user installs it and sets its path.
- **The engine's program must sit outside every project folder.** A model can write inside a project, so PROMPIT will
  not run a program from one.

## 2. Pick your door

| Your engine | Door | PROVIDER | What the user sets |
|---|---|---|---|
| A llama.cpp fork, or any program that behaves like `llama-server` | llama.cpp (section 3) | `local` | Engine paths: the server program |
| An engine run behind the Pro-Strata front end | Pro-Strata (section 4) | `strata` | Engine paths: front end and engine |
| vLLM, or a fork that keeps its command line (Linux only) | vLLM (section 5) | `vllm` | The vLLM program and a models folder |

**The llama.cpp door is the easiest.** A llama.cpp fork that keeps `llama-server`'s flags and HTTP routes usually
needs no change to PROMPIT at all.

---

## 3. The llama.cpp door

### 3.1 Where PROMPIT finds the program

- The user can set the full path under Engine paths (`llama_binary`). SAVE refuses a path that is not a file.
- A build fetched through PROVIDER's Download (`prompit_engines.ts`) lives in its own engines folder, and sets
  `llama_binary` only when the user ticks "Make it the engine path". It is the same door: the same `--help` probe,
  launch line and checks as any other `llama-server`.
- With nothing set, PROMPIT searches the usual unpack folders for `llama-server` or `server` (`.exe` on Windows); see
  `llamaBinary` and `foundLlamaServer`. The newest `bNNNN` build folder wins, and a program inside a registered
  project is never used.

### 3.2 `--help` is the contract

PROMPIT runs `<program> --help` once per program. It runs with no stdin, the blanked environment (3.4) and a 60 s
clock (`probeLlamaFlags`). It reads stdout and stderr together. **Every `--word` token anywhere in that text counts
as a flag your build accepts.**

Traps:

- **List every flag you accept.** PROMPIT does not pass a flag that is missing from `--help`, and the feature behind
  it quietly goes away. Some of these drops are named in a notice; others are silent.
- **Do not mention flags you do not accept,** not even in prose ("unlike `--foo`"). PROMPIT will pass them.
- **A help text with no `--flag` at all, or a probe that fails or times out, means PROMPIT assumes every flag
  exists** (`hasFlag`) and passes all of them. So make `--help` print its flags and exit fast.
- `(env: LLAMA_API_KEY)` anywhere in the help moves the key off the command line and into that variable
  (`helpKeyEnv`).
- `--load-mode`'s values are read from `- name:` lines under the flag (`helpLoadModes`). `--spec-type`'s values are
  read from the flag's own line (`helpSpecTypes`).

### 3.3 The launch line

Your program **must** accept these, because they are always passed:

```
--model <file> --host 127.0.0.1 --port <port> --ctx-size <n> --n-gpu-layers <n> --threads <n>
```

These are passed **only when `--help` lists them**:

- `--api-key`, `--alias`, `--parallel`, `--kv-unified`, `--batch-size`, `--ubatch-size`, `--cont-batching`.
- `--jinja`, `--no-context-shift`, `--no-warmup`, `--metrics`, `--no-webui`, `--cache-ram`, `--ctx-checkpoints`.
- `--flash-attn`, `--load-mode` (or `--no-mmap`), `--mmproj`, `--cache-type-k` / `--cache-type-v`, `--cache-reuse`.

These are passed **when the user picks that DECODING**, and only partly gated on `--help`:

- ngram: `--spec-type ngram-mod` with its three `--spec-ngram-mod-*` options, only if `--spec-type` is listed.
- MTP: `--spec-type draft-mtp`, plus `--model-draft` (or `--spec-draft-model`) for a head file. `mtpPlan` decides
  from the `--spec-type` values your help gave. A build known to lack `draft-mtp` runs Plain with a note.
- Draft model: `--model-draft` or `--spec-draft-model` (whichever is listed), with `--spec-type draft-dflash` for a
  DFlash drafter, then `--spec-draft-n-max` and a draft-layers flag if listed. `draftPlan` refuses START when a build
  is known to lack `draft-dflash`.

So if you list `--spec-type`, list its values on the flag's own line.

The exact rules are in `llamaArgs`.

The line always ends with the safety flags (`engineSafetyArgs`), each only if listed:

- `--offline` and `--no-agent`.
- `--no-ui-mcp-proxy`: the MCP proxy off by its own name, whatever turned it on.
- `--mirostat 0`.
- Each flag in `ENGINE_UNSET_FLAGS` with an **empty value**, which must mean "unset".

### 3.4 Environment and process

- **Environment.** `ENGINE_ENV_BLANKS` sets known credential variables, and a few `LLAMA_ARG_*` settings, to empty;
  treat empty as unset. `PATH` and the GPU runtime's variables are inherited.
  - That includes one-way switches that open the server up (unauthenticated tools, private media URLs, the MCP
    proxy's private URLs). A switch read from the environment must turn on only for an explicit yes, so a blank
    leaves it off.
  - A yes/no setting that would refuse a blank value is kept off by a flag instead (`--no-ui-mcp-proxy`, 3.3).
- **Config files.** The config-file lookup is pointed at an empty folder: `APPDATA` / `PROGRAMDATA` on Windows,
  `XDG_CONFIG_HOME` on Linux (`engineConfigEnv`). Read settings from there or not at all, never from somewhere else.
- **Streams.** stdin is null; stdout and stderr are read line by line (3.7).
- **Child processes.** On Windows the engine runs in a Job Object that allows **one** process
  (`engineJobProcesses`). Your server must not start helpers.
- **The key.** A fresh random key per PROMPIT launch, sent as `Authorization: Bearer <key>`.
  - List `--api-key` in `--help` and refuse every request without the key. PROMPIT locks the engine to itself only
    then.
  - The secondary engines need it too (section 6).

### 3.5 HTTP routes PROMPIT calls

| Route | When | What PROMPIT reads |
|---|---|---|
| `GET /props` | Every 750 ms after start, up to 10 min | Ready = 2xx and a body with no `error` key (`propsReady`). While loading, answer 503 with an `error`. From the ready body: `default_generation_settings.n_ctx` (or `n_ctx`), `chat_template`, and optionally `chat_template_caps.supports_reasoning_effort`, `.supports_preserve_reasoning`, `.reasoning_effort_levels` and `.reasoning_effort_rejected`. |
| `GET /v1/models` | Once at ready (5 s) | Vision, if the JSON holds `"multimodal": true`, `"vision": true`, or `modalities` naming `image`. |
| `POST /v1/chat/completions` | Every request | Streamed (see below). |
| `POST /v1/chat/completions` with `stream: false` | With SUBAGENTS on: digests of an `@` attachment too large to fit | `choices[0].message.content`. Sent with `reasoning_effort: "none"`, `temperature`, `max_tokens`, and `id_slot: 1` on the two-slot layout. |

The text engine is asked nothing else: no `/health`, `/slots`, `/tokenize` or `/metrics`.

**The chat request** (`buildRequest` in `prompit_request.ts`):

- Always sent:
  - `model`, `messages` (system first), `stream: true`, `stream_options: {include_usage: true}`, `max_tokens`.
  - `temperature` and `top_p`; `top_k`, `min_p`, `dry_multiplier` and `presence_penalty` when set.
  - `reasoning_effort`. `none` means thinking off. Where `/props` gives `chat_template_caps.reasoning_effort_levels`
    (minus `reasoning_effort_rejected`), PROMPIT sends only levels from that list (`templateEffortLevels`,
    `effortForLevels`). Otherwise the top level is sent as the word the template uses (`high` or `xhigh`).
- Sent when they apply:
  - `tools` with `tool_choice: "auto"`.
  - `id_slot`.
  - `reasoning_budget_tokens` with `reasoning_budget_message`.
- Pictures come as `image_url` data-URI parts.
- Kept reasoning comes back as `reasoning_content` on assistant turns.
- Accept unknown fields and ignore them.

**The stream** is Server-Sent Events, OpenAI style:

- `data:` lines, ending with `data: [DONE]`.
- Per chunk:
  - `choices[0].delta.content`.
  - `delta.reasoning_content` (or `delta.reasoning`).
  - `delta.tool_calls[]` with `index`, `function.name` and `function.arguments`.
  - `finish_reason`.
- In the last chunk: `usage` with `prompt_tokens`, `completion_tokens` and `prompt_tokens_details.cached_tokens`.
- `completion_tokens` is compared with what was streamed. When it is 200 or more and fewer than one character arrived for
  every eight tokens, the step is reported as output the engine generated but never sent (`output-lost`). Display and
  record only; nothing else changes.
- `timings` (`cache_n`, `prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`) is optional but feeds the speed
  figures.
- A chunk carrying `error.message` ends the request with that message.

**Tools** are offered when the template mentions `tools` and `--help` lists `--jinja` (on contexts of at least
`LOOP_TOOLS_MIN_CTX` tokens), including Pro-Strata (`engineHoldsToolCalls` in `prompit_request.ts`; Pro-Strata latches
Text Mode on parser drift and sends `timings_per_token` heartbeats while decoding). Fences are always accepted.

**Thinking** is detected when the template mentions `<think>`, `thinking`, `reasoning_content` or `reasoning`.

### 3.6 Model files

PROMPIT reads GGUF headers itself (`readGgufHeader` in `prompit_gguf.ts`). It keeps **no list of architectures**,
so a new `general.architecture` is fine. What it uses:

- **Required for a text model:**
  - `general.architecture`, a tokenizer (`tokenizer.ggml.model`), and `<arch>.block_count`.
  - `<arch>.context_length`, `<arch>.embedding_length`, and the attention head counts.
  - Without these, sizing and some pickers do less.
- **Optional sampling defaults:** `general.sampling.temp`, `.top_k`, `.top_p` and `.min_p`.
- **What a file is** comes from its header, not its name:

  | Kind | Header test | Function |
  |---|---|---|
  | Vision encoder | `general.type = "mmproj"` or architecture `clip` | `isVisionEncoder` |
  | MTP head file | `<arch>.nextn_predict_layers` > 0 and ≥ the block count, or a tensor list holding only those layers | `isMtpHead` |
  | Model with its own MTP layer | 0 < `nextn_predict_layers` < block count | `hasOwnMtp` |
  | DFlash drafter | `general.architecture = "dflash"` with no Markov head tensor | `isDflashDrafter` |
  | Image model (not for this door) | No tokenizer and no block count | `isImageModel` |
  | Embedding model (EMB's) | `<arch>.pooling_type` set to a pooling type PROMPIT knows (`EMBED_POOLINGS`) | `isEmbeddingModel` |
  | Decision model (DCN's) | `<arch>.decision.type` set | `isDecisionModel` |

- **Two name fallbacks remain** (`listModels`):
  - A file whose header cannot be read and whose name starts `mmproj` is taken for a vision encoder.
  - A file under 1 GB with `mtp` in its name is hidden from the model list unless its header says it has its own
    MTP layer.
- **Multi-part files:** only the `-00001-of-NNNNN.gguf` part is listed and passed.

### 3.7 Log lines

Every line goes through secret redaction, then into the engine log. Its colour comes from llama.cpp's level letter
after the timestamp:

```
/^\s*(?:\[[^\]]*\]\s*)?[\d.:]+\s+([IWEDV])\s/      E = error, W = warning, anything else = info
```

**Lines without a level letter** fall back to their words:

- `error`, `failed`, `fatal`, `cannot` or `unable to` show red.
- `warn`, `warning` or `deprecated` show amber.
- Which stream a line came from decides nothing.

So print a level letter on every line. (Phrases like `no error` or `0 errors` are ignored by the fallback, but a
level letter is unambiguous.)

**Certain load failures** (`FATAL_LOAD_PATTERNS`) are read as fatal and stop automatic restarts.

### 3.8 Crashes and STOP

- An engine that exits on its own is restarted after 3, 6, 12, 24 and 48 s (`crashPlan`). After five tries in a row
  PROMPIT stops trying and says so.
- A run of more than 60 s answering `/props` resets the count.
- STOP must leave no process behind.

---

## 4. The Pro-Strata door

Pro-Strata is two programs: a **front end** (llama.cpp's server code, with its own engine behind it) and an
**engine**. PROMPIT starts the front end, and the front end starts the engine. It runs on Linux and Windows.

### 4.1 Settings

- The user sets both paths under Engine paths (`strata_frontend`, `strata_engine`). They are never searched for.
- Both must be runnable files outside every project folder (`strataBinaries`).
- Extra engine options go in `strata_options`, checked by `strataOptionsCheck`:
  - PROMPIT's own flags are refused (`strataOwnOptions`).
  - Control characters are refused.
  - A value with a slash must be an absolute path outside every project.
  - At most 2,000 characters and 64 words.

### 4.2 The launch line (`strataArgs`)

```
<front end> --engine <engine> --model <gguf> --host 127.0.0.1 --port <port> --alias <name> --threads <n>
            [--mmproj <file>] <every safety flag> -- --max-context <ctx> [--model <gguf> --threads <n>] <options>
```

- **The safety flags are passed unconditionally:** `--offline`, `--no-agent`, `--mirostat 0`, and each of
  `ENGINE_UNSET_FLAGS` with an empty value. The front end must accept all of them.
- **No `--api-key` on the line.** The key is always in `LLAMA_API_KEY` (`strataSpawnEnv`).
- **The environment** also carries the blanks and the empty config folder (3.4), plus `AMD_OPT_FLUSH=0`. The working
  folder is that empty config folder.
- **Everything after `--` belongs to the engine.** The front end adds `--serve` and talks to the engine over
  Pro-Strata's own serve protocol. That protocol is defined in Pro-Strata's repository, not here.
- **The engine's file name matters** (`strataReadsGguf`).
  - If it is `strata-poly` (`.exe` on Windows), PROMPIT also passes:
    - `--model` and `--threads`.
    - KV QUANT and DECODING as `--kv`, `--no-draft` and `--draft-model`.
    - The tuning flags `--tail-skip`, `--cache-bias`, `--vram-reserve-mib`, `--resident-budget-gib`, `--batch` and
      `--batch-mtp` (`strata` only), each only if that program's `--help` lists it (`--batch` and `--batch-mtp` also
      require the front end's `tuning for strata:` line to list them; `--batch-mtp` also requires `plan: batch-mtp yes`
      and `--batch >= 2`).
    - KV QUANT and the Pro-Strata tuning values come from a Prop profile's own Pro-Strata settings when the profile
      names them, else from the ENGINE panel (`strataKvOf`, `strataTuneOfOpts`). Either way they reach the line the same
      way.
    - When `--batch N` (`N >= 2`) is active, `/props`'s `total_slots` reports the live slot count (`strataBatchSlotsActive`).
      PROMPIT never sends `id_slot` to Pro-Strata (`slots2Active()` stays false); the front end schedules requests onto
      slots itself.
    - It also asks `--plan` (4.4).
  - Any other engine name gets `--max-context` and the user's options only. If KV QUANT or DECODING is set, a note
    says they were not passed.
- **Two processes.** On Windows the Job Object allows two (`engineJobProcesses`): the front end and its engine. The
  engine must not start a third.
- **STOP** gives the front end 20 s to end.

### 4.3 What PROMPIT reads from `--help`

Both programs are asked `--help` (20 s, output capped at 64 KiB). An answer without the word `usage` is discarded
and asked again later. Lines read:

| Line | From | Meaning |
|---|---|---|
| `kv formats: <names>` | Engine | The `--kv` names it takes |
| `kv formats for strata: <names>` | Front end | The same, for models it routes elsewhere |
| `tuning for strata: --flag ...` | Front end | Which tuning flags it passes on |
| `thinking cap: ... reasoning_budget_tokens` | Front end | It honours the thinking cap |
| A line starting `--flag` (up to 8 spaces in) | Either | That option exists; `--plan` in the front end's help turns on 4.4 |

### 4.4 The `--plan` answer

PROMPIT asks for a plan when the engine is `strata-poly` and the front end's `--help` lists `--plan`
(`strataPlanAsked`). It runs:

```
<front end> --plan <the launch line from 4.2>
```

It runs with no stdin, stderr discarded, a 20 s clock, and only the first 64 KiB of stdout read. The exit code
decides what happens:

| Exit | Meaning |
|---|---|
| 0 | stdout is parsed as a plan |
| 2 | The model cannot be read. Kept, not asked again for this build, model and line |
| Anything else | No answer. Asked again next time |

**Grammar** (`strataModelPlanIn`):

- Each line is `plan: <key> <value>`.
- The key matches `[a-z0-9-]{1,40}`.
- The first line of each key wins. Unknown keys are ignored, so you can add your own.
- A name matches `[a-z0-9_]{1,40}`.

| Key | Required | Value | Effect |
|---|---|---|---|
| `model` | yes | `<arch> <engine>` (arch `[A-Za-z0-9_.-]{1,80}`) | The architecture, and which program would run it |
| `kv` | yes | Names, space-separated | Every `--kv` name the model takes |
| `cache-bias` | yes | `yes` or `no` | Whether `--cache-bias` is passed |
| `kv8` | no | One name | The model's 8-bit cache name |
| `draft` | no | Names | `dflash` allows DECODING = Draft model with a DFlash drafter of the model's width |
| `batch` | no | Integer `2..32` | Max concurrent slots per GPU (`--batch N`); caps explicit PARALLEL SLOTS values (default Off / 1 solo slot) |
| `batch-mtp` | no | `yes` | Allows optional `--batch-mtp` on `strata` models when PARALLEL SLOTS ≥ 2 |
| `refuse` | no | Text (control characters become spaces, 600 characters kept) | START is refused: "Pro-Strata would refuse this load: <text>" |

**A missing or malformed `model`, `kv` or `cache-bias` line voids the whole plan**, and so does a bad `kv8`. PROMPIT
then uses its older built-in rules and says so (`STRATA_NO_PLAN_NOTE`).

**PROMPIT asks twice per START:** once without the user's options (the model's own plan), and once with the full line.
A `refuse` from either stops START.

**KV QUANT maps to `--kv` like this** (`strataKvFromPlan`):

- f16 always sends `fp16`.
- q8_0 sends the `kv8` name.
- `q4_0` and `k8v4` are sent if listed in `kv`.
- A choice the model does not take falls back to the 8-bit cache, then to `fp16`, with a note.

Example answer:

```
plan: model myarch strata-poly
plan: kv fp16 q8_0 q4_0
plan: kv8 q8_0
plan: cache-bias no
```

---

## 5. The vLLM door (Linux)

This door runs vLLM itself. A fork can use it only if it keeps vLLM's command line and routes.

- **Launch** (`vllmArgs`):
  - The base line is `<program> serve <folder> --host 127.0.0.1 --port <port> --served-model-name <name>
    --max-model-len <ctx> --generation-config vllm --enable-prompt-tokens-details --enable-per-request-metrics`.
  - The chosen tool and reasoning parsers are added.
  - Last come the user's options, from a fixed allowlist (`VLLM_OPTIONS_ALLOWED`).
- **Key and environment:**
  - The key is in `VLLM_API_KEY`, never on the line.
  - The environment is the blanks, the empty config folder, and `VLLM_ENV_PINS` (no usage reports, offline, no
    plugins).
- **Sandbox requirement:** it starts only where PROMPIT's Linux sandbox uses bubblewrap (`vllmWallRefusal`).
- **Model folders** (`scanVllmFolder`, `vllmFolderRefusal`):
  - `config.json` and `.safetensors` at the top.
  - No pickle weights (`.bin`, `.pt`, `.pth`, `.pkl`, `.ckpt`) within three levels.
  - At most 5,000 entries.
  - Never a GGUF.
- **Ready check:** `/health` answers 200, then `/v1/models` with the key lists the served name with `max_model_len`.
- **Text only.**
- **Process:** started as its own process group, and STOP signals the whole group.
- **Log level** comes from a leading `DEBUG` / `INFO` / `WARNING` / `ERROR` / `CRITICAL`.

## 6. Secondary engines (audio, decision, embedding)

These run on their own fixed ports with the **same program as the llama.cpp door**; there is no separate path for
them. If you want them on your build, they require:

- `--api-key` listed in `--help`. Here there is no "assume every flag" fallback: an unread help means they do not
  start.
- `/health` answering 200 when loaded.
- `GET /v1/models` answering **401 without the key and 200 with it** (`secondaryIdentityHolds`). Anything else, and
  PROMPIT stops the engine and sends it nothing.

## 7. Checklist

1. `<program> --help` exits fast, lists every flag you accept, and mentions none you do not.
2. The six always-passed flags (3.3) and the safety flags with empty values are accepted.
3. Requests without the key get 401.
4. `/props` answers 503 with an `error` body while loading, then 200 with `n_ctx` and `chat_template`.
5. The chat stream is SSE, carries `usage`, and ends with `[DONE]`. A `stream: false` request gets one JSON answer.
6. Log lines carry llama.cpp's level letter.
7. STOP leaves no process. Killing the engine makes PROMPIT restart it with back-off.
8. Pro-Strata only:
   - `--help` contains `usage`.
   - `--plan` prints the three required lines and exits 0, or exits 2 for an unreadable model.
   - `refuse` stops START.
9. If you changed PROMPIT, run the suite:
   `deno test --allow-read --allow-write --allow-run --allow-net --allow-env --allow-ffi prompit_test.ts`. It
   rewrites `prompit_state.json`, so run it in a copy.

**Not verified on Windows** means exactly that. Say which platform you ran each step on.

## 8. Adding a fourth kind of engine

This is a change to PROMPIT, not a setting. It touches, together:

- `ENGINE_PROVIDERS` in `prompit_state.ts`.
- The PROVIDER menu in the page.
- A branch in `buildRequest` (`prompit_request.ts`).
- A start, ready and stop path in `prompit_engine.ts`.
- The launchers' `--allow-net` list.

It has to keep everything in section 1. It is reviewed like any other change, with tests for each refusal.

## 9. Where the contract lives

| Topic | Code | Tests in `prompit_test.ts` |
|---|---|---|
| Launch line, safety flags | `llamaArgs`, `engineSafetyArgs`, `ENGINE_UNSET_FLAGS` | "llamaArgs sets what PROMPIT needs and omits the crash triggers" |
| Environment | `ENGINE_ENV_BLANKS`, `engineConfigEnv` | "engine: the credentials PROMPIT might hold are blanked for llama-server, PATH is not", "engine (security, b12611): llama.cpp's newer one-way switches are blanked and its MCP proxy is kept off" |
| Finding the program | `llamaBinary`, `foundLlamaServer` | "engine v12.10: llama-server is found where its release archive unpacks, ..." |
| The engine Download | `prompit_engines.ts`, `prompit_enginecatalog.ts` | "engines: the pinned catalog is sound and inside the signed ceilings; ...", "engines: a download installs the pinned build through the real unpack child: ..." |
| Crash restart | `crashPlan`, `LLAMA_MAX_RESTARTS` | "D1: crashPlan backs off, and stops at the cap" |
| GGUF recognition | `prompit_gguf.ts` | "gguf v12.66: the header says whether a file has its own MTP layer or is an MTP head, ...", "DFlash 1: a drafter is known by its own header, ..." |
| Pro-Strata launch | `strataArgs`, `strataSpawnEnv` | "Strata: the launch line is the front end's, loopback, keyless, with every safety flag, and the engine's after --" |
| `--plan` | `strataModelPlanIn`, `strataPlanAsked` | "next version: a --plan answer is read line by line, ...", "next version: a build is asked for its plan only when strata-poly is the engine ..." |
| Job Object | `engineJobProcesses` | "v12.126: Pro-Strata's job allows two processes; every other engine's one" |
| vLLM options | `VLLM_OPTIONS_ALLOWED` | "vLLM: the options are an allowlist, written in full, and everything else is refused with the reason" |
| Request and stream | `buildRequest`, the stream reader in `prompit_request.ts` | |
| Secondaries | `prompit_secondary.ts` | |

If you change any symbol named in this file, change this file in the same commit.
