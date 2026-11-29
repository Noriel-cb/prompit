# Releasing: the llama.cpp builds PROMPIT downloads

This note is for the person who changes which llama.cpp build PROMPIT downloads. It is not shipped with a release.

The list of builds is `ENGINE_CATALOG` in `prompit_enginecatalog.ts`. It is signed code. Each entry holds the tag, the
archive files, each file's size and SHA-256, the entry count and unpacked bytes, and the size and SHA-256 of every file
PROMPIT keeps. On Linux it also holds the library links PROMPIT makes itself.

## Each time the pinned tag changes, for each build type

1. **Read the engine's changes** from the last pinned tag to the new one:
   - Look for new command-line switches and `LLAMA_ARG_*` variables. A switch that opens a network door must be
     blanked or refused the way `ENGINE_ENV_BLANKS` handles the October tunnel switch.
   - Look for fixed vulnerabilities in the GitHub advisories and the release notes.
   - Write down what you found in this file, under the tag.
2. **Pin the files from the real release files, never from memory.**
   - Download each archive from `https://github.com/ggml-org/llama.cpp/releases/download/<tag>/<file>`.
   - Record its size and SHA-256.
   - Read every entry in it. Keep only `llama-server`, `llama-fit-params`, the libraries and the licence files, and
     pin each kept file's size and SHA-256.
   - Pin each Linux link with its exact target.
   - Leave every other program out (`llama-connect`, `llama-cli` and the rest).
   - The NVIDIA build is two archives: the build and NVIDIA's CUDA runtime.
3. **Check the result.** `engineCatalogProblems()` must be empty. The suite holds it to empty and holds every entry to
   the ceilings in signed code.
4. **Run each type before you record it.**
   - Run the build on real hardware of that type: download it through PROVIDER, load a model and send a chat.
   - Then fill that build's `ranOn` with the machine, for example "the GPU, its driver version, Windows 11", and add a row
     to the table below.
   - A type with no `ranOn` shows **Not run by us** in the Download window.
5. **Check the NVIDIA driver figures** against NVIDIA's CUDA Toolkit release notes for the CUDA version of the new
   build (`NVIDIA_DRIVER_MIN` and `NVIDIA_DRIVER_FULL` in `prompit_engines.ts`).
6. **Re-sign.** The catalog and both download helpers are signed files.

## Runs recorded

| Tag | Build type | System | Ran on | Date | By |
|---|---|---|---|---|---|
| b12611 | — | — | Nobody has run a downloaded build on real hardware yet. | — | — |

## Notes per tag

### b12611 (built 2026-11-21, pinned 2026-11-25)

- **Pinned from:** the real release files.
- **Archive sizes:** Linux 23 MB / 37 MB / 814 MB, Windows 25 MB / 39 MB / 749 MB (CPU / Vulkan / NVIDIA with its
  runtime).
- **14-day rule:** the library catalog's rule that a release must be at least 14 days old was not applied to this pin.
- **Switches reviewed:** three switches are new since b11977, each off unless set:
  - `--allow-unauthenticated-tools`: lets server tools and MCP run on a non-loopback address without a key.
  - `--media-allow-private-urls`: lets an image or audio URL point at localhost or the LAN.
  - `--ui-mcp-proxy-allow-private-urls`: lets the MCP proxy reach local or LAN addresses (with `--ui-mcp-proxy`).

  PROMPIT never passes them, and since #59 it starts llama-server with their three `LLAMA_ARG_*` variables blank (a
  blank leaves each one off) and with `--no-ui-mcp-proxy`, so the MCP proxy stays off too.
- **Steam Deck:** no Download. Nobody has run these Ubuntu builds on SteamOS.
- **Linux needs:** glibc 2.34 or newer, and libgomp.
