#!/bin/sh
# ===========================================================================
#  A watchdog OUTSIDE PROMPIT, for Linux (v12.12): the counterpart of
#  watchdog.ps1. Reads one file's age and one pid; cannot be talked to.
#  Kills a hung PROMPIT; optionally restarts a dead one.
#
#  PROMPIT writes .prompit_loop/liveness every minute while it runs (whether or
#  not a butler exists). The owner lock prompit_state.json.owner names the pid
#  holding the app port and the instant that process started.
#    liveness fresh                               -> nothing
#    liveness stale AND the lock's process alive  -> HUNG: end its tree, log
#    liveness stale AND no such process (or lock) -> DEAD: log; with --restart,
#                                                    start PROMPIT again
#  Everything it does is appended to .prompit_loop/watchdog.log. It never
#  writes to alerts.jsonl (that file is hash-chained by PROMPIT and a foreign
#  line would read as a break); the courier's silence alert is how a kill
#  reaches your phone.
#
#  The DEPLOY panel registers it as a systemd user timer, every 5 minutes:
#    sh watchdog.sh --install /opt/prompit [--restart] [--stale-minutes 5]
# ===========================================================================
INSTALL=""
STALE=5
RESTART=0
while [ $# -gt 0 ]; do
  case "$1" in
    --install) INSTALL="$2"; shift 2 ;;
    --stale-minutes) STALE="$2"; shift 2 ;;
    --restart) RESTART=1; shift ;;
    *) echo "unknown argument: $1"; exit 2 ;;
  esac
done
if [ -z "$INSTALL" ] || [ ! -d "$INSTALL" ]; then
  echo "usage: watchdog.sh --install DIR [--restart] [--stale-minutes N]"; exit 2
fi
case "$STALE" in ''|*[!0-9]*) echo "--stale-minutes takes a whole number"; exit 2 ;; esac

LOOP="$INSTALL/.prompit_loop"
LOG="$LOOP/watchdog.log"
LIVE="$LOOP/liveness"
LOCK="$INSTALL/prompit_state.json.owner"
mkdir -p "$LOOP"
note() { line="$(date -Iseconds)	$1"; printf '%s\n' "$line" >> "$LOG"; printf '%s\n' "$line"; }

now=$(date +%s)
age=""
if [ -f "$LIVE" ]; then age=$(( (now - $(stat -c %Y "$LIVE")) / 60 )); fi

# The lock is {"pid":123,"port":8000,"started":"2026-...Z"}. Read without jq.
owner=""
started=""
if [ -f "$LOCK" ]; then
  owner=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LOCK" | head -n 1)
  started=$(sed -n 's/.*"started"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$LOCK" | head -n 1)
fi
# Never act on ourselves, whatever the lock says: a lock naming this process is
# a recycled id, and that is not a hung PROMPIT.
if [ -n "$owner" ] && [ "$owner" = "$$" ]; then note "the owner lock names this watchdog; refusing to act on it"; owner=""; fi

# IDENTITY, NOT JUST EXISTENCE (as in watchdog.ps1). A stale lock plus a
# recycled pid can name an unrelated process, and ending that tree would be a
# disaster. The candidate must be deno, and must have started within 120 s of
# the lock's own "started" (the process's launch instant). /proc/<pid>/stat's
# field 22 is its start time in clock ticks after boot; /proc/stat's btime is
# the boot instant.
alive=0
if [ -n "$owner" ] && [ -d "/proc/$owner" ]; then
  comm=$(cat "/proc/$owner/comm" 2>/dev/null)
  if [ "$comm" = "deno" ] && [ -n "$started" ]; then
    lock_s=$(date -d "$started" +%s 2>/dev/null)
    ticks=$(sed 's/.*) //' "/proc/$owner/stat" 2>/dev/null | cut -d' ' -f20)
    hz=$(getconf CLK_TCK)
    boot=$(sed -n 's/^btime //p' /proc/stat)
    if [ -n "$lock_s" ] && [ -n "$ticks" ] && [ -n "$hz" ] && [ -n "$boot" ]; then
      d=$(( boot + ticks / hz - lock_s ))
      if [ "$d" -lt 0 ]; then d=$(( -d )); fi
      if [ "$d" -lt 120 ]; then alive=1
      else note "pid $owner exists but its start time does not match the lock (recycled pid?); not killing"; fi
    else
      note "pid $owner exists but its identity could not be verified; not killing"
    fi
  else
    note "pid $owner exists but is not this PROMPIT (process '$comm', or no start time in the lock); not killing"
  fi
fi

if [ -n "$age" ] && [ "$age" -le "$STALE" ]; then exit 0; fi   # fresh: nothing to say

# Everything PROMPIT started, children first: sandboxed runs, the engine, terminals.
tree() { for c in $(ps -o pid= --ppid "$1" 2>/dev/null); do tree "$c"; echo "$c"; done; }

if [ "$alive" = 1 ]; then
  note "HUNG: liveness is ${age:-?} min old, pid $owner alive -> ending its tree"
  kids=$(tree "$owner")
  # shellcheck disable=SC2086
  kill -TERM $kids "$owner" 2>/dev/null
  sleep 2
  # shellcheck disable=SC2086
  kill -KILL $kids "$owner" 2>/dev/null
  sleep 1
  if [ -d "/proc/$owner" ]; then note "kill did not take; leaving it for a person"; else note "killed"; fi
  rm -f "$LOCK"
else
  if [ -z "$age" ]; then why="no liveness file"; else why="liveness $age min old"; fi
  note "DEAD: $why, no live pid"
fi

if [ "$RESTART" = 1 ]; then
  if [ ! -f "$INSTALL/prompit.sh" ]; then note "cannot restart: no prompit.sh in $INSTALL"; exit 0; fi
  note "restarting: $INSTALL/prompit.sh --no-open"
  # Its own transient unit: this watchdog runs as a oneshot service, and
  # whatever a oneshot starts is ended with it when it exits.
  if [ -x /usr/bin/systemd-run ]; then
    /usr/bin/systemd-run --user --collect --quiet --unit="prompit-app-$now" --working-directory="$INSTALL" -- /bin/sh "$INSTALL/prompit.sh" --no-open
  else
    (cd "$INSTALL" && setsid sh ./prompit.sh --no-open >/dev/null 2>&1 &)
  fi
fi
