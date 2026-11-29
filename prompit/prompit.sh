#!/bin/sh
# ===========================================================================
#  PROMPIT launcher for Linux and macOS (v11.22). Measured on Ubuntu 26.04
#  (v12.9); macOS has never run it. Keep it beside prompit_server.ts and
#  index.html.
#
#  Same flags as prompit.bat minus its one Windows-only one,
#  --allow-env=SystemRoot. --allow-ffi is here too since v12.11: the Linux
#  terminal opens its pseudo terminal through libc. FFI is used only by
#  prompit_pty.ts, and every sandboxed child still runs with --deny-ffi. The
#  server can already start any program (--allow-run), so FFI adds no reach
#  beyond that. Bare, as on Windows.
#  Off Windows the second wall is bubblewrap (Linux, install `bwrap`) or the
#  seatbelt profile (macOS, built in); PROMPIT's start line says which it
#  found, or that it found none.
# ===========================================================================
cd "$(dirname "$0")" || exit 1
# An update cut off part-way (next version; Planning's ruling R2) is put back
# FIRST, before this script looks for its own files, since the cut may have left
# any of them out of place. It runs from the whole copy of the old applier the
# apply made in .prompit_update/putback/ (the install's own may be the one cut),
# with the applier's permissions: this folder only. No copy, or a put-back that
# did not finish: stop and say so, never guess. Then this script starts again
# from its top (one compound command: sh reads a script as it runs it).
if [ -z "${PROMPIT_APPLIED:-}" ] && [ -f .prompit_update/applying.json ]; then
  PROMPIT_APPLIED=1; export PROMPIT_APPLIED
  PUTBACK_DENO=deno
  command -v deno >/dev/null 2>&1 || PUTBACK_DENO="${DENO_INSTALL:-$HOME/.deno}/bin/deno"
  if [ ! -f .prompit_update/putback/prompit_apply.ts ] || [ ! -f .prompit_update/putback/prompit_sign.ts ]; then
    echo "[X] An update was cut off part-way, and the copy that puts it back (.prompit_update/putback) is missing. Nothing was changed. Restore this folder from the release you installed."; exit 1
  fi
  echo "[i] An update was cut off part-way. Putting the previous files back before anything else."
  if ! "$PUTBACK_DENO" run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=. --allow-write=. .prompit_update/putback/prompit_apply.ts; then
    echo "[X] The cut-off update could not be fully put back (the lines above say what). Restore this folder from the release you installed."; exit 1
  fi
  exec sh ./prompit.sh "$@"
fi
for f in prompit_server.ts index.html prompit_writer.ts; do
  if [ ! -f "$f" ]; then echo "[X] $f was not found in $(pwd). Keep prompit.sh next to it."; exit 1; fi
done
# A file manager's double-click does not read ~/.bashrc, which is where Deno's
# own installer puts its folder on PATH, so look where that installer puts the
# binary too (v12.10). Every child PROMPIT starts runs this same deno.
DENO=deno
if ! command -v deno >/dev/null 2>&1; then
  DENO="${DENO_INSTALL:-$HOME/.deno}/bin/deno"
  if [ ! -x "$DENO" ]; then
    echo "[X] deno is not on PATH or in $DENO. Install Deno 2.x: https://deno.com"; exit 1
  fi
  echo "[i] deno is not on PATH here; using $DENO"
fi
# An update the operator confirmed in PROMPIT's UPDATES window (next version) is
# applied HERE, before the server starts, by the signed applier, which may read
# and write this folder only. It always clears the waiting note, so it runs once,
# and it puts every file back if the new ones do not pass their check. sh reads a
# script as it runs it, and the applier may just have replaced this file, so the
# whole step is one compound command (read whole before it runs) that ends by
# starting the launcher again from its top. PROMPIT_APPLIED stops a second pass.
if [ -z "${PROMPIT_APPLIED:-}" ] && [ -f .prompit_update/pending.json ]; then
  PROMPIT_APPLIED=1; export PROMPIT_APPLIED
  echo "[i] Applying the update you confirmed in UPDATES before the server starts."
  "$DENO" run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=. --allow-write=. prompit_apply.ts
  exec sh ./prompit.sh "$@"
fi
if [ "$(uname)" = "Linux" ] && ! command -v bwrap >/dev/null 2>&1; then
  echo "[!] bubblewrap (bwrap) is not installed: the OS-level second wall will be OFF and the start line will say so."
fi
exec "$DENO" run --no-prompt \
  --allow-net=127.0.0.1:8000,127.0.0.1:8001,127.0.0.1:8002,127.0.0.1:8003,127.0.0.1:8004,127.0.0.1:8005,127.0.0.1:8006,127.0.0.1:8007,127.0.0.1:8008,127.0.0.1:8009,127.0.0.1:8010,127.0.0.1:8011,127.0.0.1:8012,127.0.0.1:8013,127.0.0.1:8014,127.0.0.1:8015,127.0.0.1:8016,127.0.0.1:8080,127.0.0.1:8081,127.0.0.1:8082,127.0.0.1:8083,127.0.0.1:8084 \
  --allow-read --allow-write --allow-run --allow-env=HOME,PATH,TMPDIR,DENO_DIR --allow-ffi \
  prompit_server.ts "$@"
