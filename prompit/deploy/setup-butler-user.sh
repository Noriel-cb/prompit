#!/bin/sh
# ===========================================================================
#  Create the standard Linux user PROMPIT's butlers run as, and grant it
#  exactly the folders it needs (v12.12): the counterpart of
#  setup-butler-user.ps1. Run it yourself, with sudo, once. PROMPIT never runs
#  sudo; its DEPLOY panel only shows you this command.
#
#  What it grants, and nothing else (POSIX ACLs, with setfacl):
#    read and write  the PROMPIT install folder (state, logs, stores)
#    read and write  the projects folder (the butlers' work)
#    read            the llama.cpp folder and the models folder
#    pass-through    (x only: no listing) on each folder above those that the
#                    new user could not pass before, each one printed
#  What it LOCKS, because the butler user must not reach it:
#    the courier folder (the Gotify token and any webhook addresses): owner
#    only, plus an explicit no-access entry for the butler user
#    prompit_signing.key, if it is still in the install folder
#  The account gets NO password, so nobody can log in as it. run-as-butler.sh
#  starts PROMPIT as it and asks for YOUR sudo password.
#  What does NOT hold here (v12.69, S12), said rather than implied away: the
#  install folder must stay writable by the butler user (PROMPIT's state is
#  written there), and on Linux whoever can write a folder can rename and
#  replace anything in it, whatever the file's own entry says. So the code in
#  the install, deploy/ included, is the butler user's to replace. Do not run
#  anything from the install as yourself while the butler user exists: not
#  prompit.sh, and not deploy/run-as-butler.sh under sudo from the install
#  (copy it out, owned by root, first). The Windows script can deny it; this
#  one cannot.
#  What does not work in this shape: the connectors (Discord, Telegram, Email,
#  support). The courier folder is locked from the butler user.
#
#  sudo sh setup-butler-user.sh --install /opt/prompit --projects /srv/butler-projects \
#       [--llama DIR] [--models DIR] [--courier DIR] [--user prompit-butler]
# ===========================================================================
BUTLER="prompit-butler"
INSTALL=""; PROJECTS=""; LLAMA=""; MODELS=""; COURIER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --install) INSTALL="$2"; shift 2 ;;
    --projects) PROJECTS="$2"; shift 2 ;;
    --llama) LLAMA="$2"; shift 2 ;;
    --models) MODELS="$2"; shift 2 ;;
    --courier) COURIER="$2"; shift 2 ;;
    --user) BUTLER="$2"; shift 2 ;;
    *) echo "[X] unknown argument: $1"; exit 2 ;;
  esac
done
if [ "$(id -u)" != 0 ]; then echo "[X] Run this with sudo."; exit 1; fi
for t in setfacl useradd runuser getent; do
  if ! command -v "$t" >/dev/null 2>&1; then echo "[X] $t is not installed (setfacl is in the 'acl' package)."; exit 1; fi
done
for p in "$INSTALL" "$PROJECTS"; do
  if [ -z "$p" ] || [ ! -d "$p" ]; then echo "[X] folder not found: '$p'. Pass --install and --projects."; exit 1; fi
done
# The defaults are the operator's own places, the ones PROMPIT looks in.
OWNER="${SUDO_USER:-}"
OWNER_HOME=""
if [ -n "$OWNER" ]; then OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6); fi
[ -z "$LLAMA" ] && [ -n "$OWNER_HOME" ] && LLAMA="$OWNER_HOME/llama.cpp"
[ -z "$MODELS" ] && [ -n "$OWNER_HOME" ] && MODELS="$OWNER_HOME/Models"
[ -z "$COURIER" ] && COURIER="$(dirname "$INSTALL")/PROMPIT-courier"

if getent passwd "$BUTLER" >/dev/null; then
  echo "[ok] user $BUTLER already exists; leaving it as it is"
else
  # No password is set: the account is locked for logins from the start.
  useradd --create-home --shell /bin/bash --comment "PROMPIT butler" "$BUTLER" || { echo "[X] useradd failed"; exit 1; }
  echo "[ok] created standard user $BUTLER (no sudo, no password, cannot log in)"
fi

# Pass-through on every folder above $1 that the butler cannot pass yet, and
# nothing more: x lets it walk through, not list what else is there.
passthrough() {
  # v12.75 (review C6): from the folder's absolute path. Given a relative one, dirname ends at ".", never at "/", and this
  # loop never ended. "." stops it too, should realpath be missing.
  abs=$(realpath -m -- "$1" 2>/dev/null) || abs="$1"
  dir=$(dirname "$abs")
  while [ "$dir" != "/" ] && [ "$dir" != "." ]; do
    if ! runuser -u "$BUTLER" -- test -x "$dir" 2>/dev/null; then
      setfacl -m "u:$BUTLER:x" "$dir" && echo "[ok] pass-through (x only) $dir"
    fi
    dir=$(dirname "$dir")
  done
}
grant() {   # $1 folder, $2 rwX or rX
  passthrough "$1"
  # What is there now, then the same for whatever is made in it later (a
  # default entry, which only folders carry).
  setfacl -R -m "u:$BUTLER:$2" "$1"
  find "$1" -type d -exec setfacl -d -m "u:$BUTLER:$2" {} +
}
grant "$INSTALL" rwX;  echo "[ok] read and write  $INSTALL"
grant "$PROJECTS" rwX; echo "[ok] read and write  $PROJECTS"
if [ -n "$LLAMA" ] && [ -d "$LLAMA" ]; then grant "$LLAMA" rX; echo "[ok] read            $LLAMA"
else echo "[..] no llama.cpp folder at '$LLAMA'; run this again with --llama DIR when you know where it is"; fi
if [ -n "$MODELS" ] && [ -d "$MODELS" ]; then grant "$MODELS" rX; echo "[ok] read            $MODELS"
else echo "[..] no models folder at '$MODELS'; run this again with --models DIR when you know where it is"; fi

# THE COURIER FOLDER IS THE ALARM. It holds the Gotify token and any webhook
# addresses; the butler user must not read it, repoint it, or rewrite the
# courier. Owner only, and an explicit no-access entry that wins even if
# someone opens the folder's mode again later.
if [ -d "$COURIER" ]; then
  chmod 700 "$COURIER"
  setfacl -R -m "u:$BUTLER:---" "$COURIER"
  echo "[ok] LOCKED   $COURIER to its owner only; $BUTLER has no access"
else
  echo "[..] no courier folder at $COURIER. If you install one elsewhere, run this again with --courier DIR."
fi

# The private signing key, if it is still in the install folder: a process that
# can read it can re-sign what it changed. After the install grant above, so
# this entry replaces the one that gave read and write.
KEY="$INSTALL/prompit_signing.key"
if [ -f "$KEY" ]; then
  chmod 600 "$KEY"
  setfacl -m "u:$BUTLER:---" "$KEY"
  echo "[ok] DENIED   $BUTLER any access to prompit_signing.key (better still: move it off this machine)"
fi

# PROMPIT needs a deno the butler can run: on its PATH or in its own ~/.deno/bin.
if ! runuser -u "$BUTLER" -- sh -c 'command -v deno >/dev/null 2>&1 || [ -x "$HOME/.deno/bin/deno" ]'; then
  echo "[..] $BUTLER cannot run deno yet. Put one where it can, for example:"
  echo "       sudo install -m 755 \"\$(command -v deno)\" /usr/local/bin/deno"
fi

echo ""
echo "[!!] $BUTLER can replace any file in $INSTALL (it must write there, and Linux lets a folder's writer rename anything in it)."
echo "     Run nothing from $INSTALL as yourself or with sudo while $BUTLER exists. First copy the starter out, owned by root:"
echo "       sudo install -m 755 -o root -g root \"$INSTALL/deploy/run-as-butler.sh\" /usr/local/bin/prompit-run-as-butler"
echo "     And never run this setup again from $INSTALL with sudo: keep a root-owned copy of it too."
echo "[..] Not in this shape: the connectors (Discord, Telegram, Email, support). The courier folder is locked from $BUTLER."
echo "Next: prompit-run-as-butler $INSTALL starts PROMPIT as $BUTLER (sudo asks for YOUR password)."
echo "Check that it prints '$BUTLER' before trusting it."
