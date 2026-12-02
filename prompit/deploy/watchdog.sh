#!/bin/sh
# ===========================================================================
#  A watchdog OUTSIDE PROMPIT, for Linux (v12.12): the counterpart of
#  watchdog.ps1. Reads one file's age and one pid; cannot be talked to.
#  Kills a hung PROMPIT; optionally restarts a dead one.
#
#  PROMPIT writes .prompit_loop/liveness every minute while it runs (whether or
#  not a butler exists). The owner lock prompit_state.json.owner names the pid
#  holding the app port and the instant that process started.
#    liveness fresh                               -> nothing, not even a line
#    liveness stale AND the lock's process alive  -> HUNG: end its tree, log;
#                                                    a kill that did not take
#                                                    keeps the lock and stops
#    liveness stale AND no such process (or lock) -> DEAD: log; with --restart,
#                                                    start PROMPIT again, unless
#                                                    the lock's port is held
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
# In SECONDS (Wave C, audit M5): whole minutes rounded down, so a 5-minute limit fired at 6.
age_s=""
if [ -f "$LIVE" ]; then age_s=$(( now - $(stat -c %Y "$LIVE") )); fi
# FRESHNESS FIRST (Wave C, audit M5c): the identity checks below log when something looks wrong, and ran before this
# exit, so a lock they could not match wrote a line every 5 minutes while all was well. A future timestamp (clock
# stepped back, or a file touched ahead of now) is not fresh: allow 60 s of skew only.
if [ -n "$age_s" ] && [ "$age_s" -ge -60 ] && [ "$age_s" -le $(( STALE * 60 )) ]; then exit 0; fi   # fresh: nothing to say
age="?"
if [ -n "$age_s" ]; then age=$(( age_s / 60 )); fi   # whole minutes, for the log only

# The lock is {"pid":123,"port":8000,"started":"2026-...Z"}. Read without jq.
owner=""
started=""
port=""
if [ -f "$LOCK" ]; then
  owner=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LOCK" | head -n 1)
  started=$(sed -n 's/.*"started"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$LOCK" | head -n 1)
  port=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LOCK" | head -n 1)
fi

# THE PORT (Wave C, audit M5b): the lock names the port PROMPIT holds, and a process that does not hold it is not this
# PROMPIT. listen_inodes prints the socket inode of every listener on that port (/proc/net/tcp and tcp6, state 0A);
# holds_port says whether a process has one of them open (its own fds: readable only for our own processes, so for
# anyone else's it says no, and nothing is killed).
listen_inodes() {
  hex=$(printf '%04X' "$1")
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == p { print $10 }'
}
holds_port() {
  for ino in $(listen_inodes "$2"); do
    for fd in /proc/"$1"/fd/*; do
      if [ "$(readlink "$fd" 2>/dev/null)" = "socket:[$ino]" ]; then return 0; fi
    done
  done
  return 1
}
# Never act on ourselves, whatever the lock says: a lock naming this process is
# a recycled id, and that is not a hung PROMPIT.
if [ -n "$owner" ] && [ "$owner" = "$$" ]; then note "the owner lock names this watchdog; refusing to act on it"; owner=""; fi

# IDENTITY, NOT JUST EXISTENCE (as in watchdog.ps1). A stale lock plus a
# recycled pid can name an unrelated process, and ending that tree would be a
# disaster. The candidate must be deno, and must have started within 120 s of
# the lock's own "started" (the process's launch instant). /proc/<pid>/stat's
# field 22 is its start time in clock ticks after boot; /proc/stat's btime is
# the boot instant. Wave C (audit M5b): and its command line must name
# prompit_server.ts, and it must hold the lock's port: the courier is a deno
# too, and a lock naming it got its tree ended.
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
      if [ "$d" -ge 120 ]; then note "pid $owner exists but its start time does not match the lock (recycled pid?); not killing"
      elif ! tr '\0' ' ' < "/proc/$owner/cmdline" 2>/dev/null | grep -q 'prompit_server\.ts'; then
        note "pid $owner is a deno that is not running prompit_server.ts; not killing"
      elif [ -z "$port" ]; then note "the owner lock names no port, so pid $owner cannot be matched to it; not killing"
      elif ! holds_port "$owner" "$port"; then note "pid $owner does not hold port $port, the lock's; not killing"
      else alive=1; fi
    else
      note "pid $owner exists but its identity could not be verified; not killing"
    fi
  else
    note "pid $owner exists but is not this PROMPIT (process '$comm', or no start time in the lock); not killing"
  fi
fi

# Everything PROMPIT started, children first: sandboxed runs, the engine, terminals.
tree() { for c in $(ps -o pid= --ppid "$1" 2>/dev/null); do tree "$c"; echo "$c"; done; }

if [ "$alive" = 1 ]; then
  note "HUNG: liveness is $age min old, pid $owner alive -> ending its tree"
  kids=$(tree "$owner")
  # shellcheck disable=SC2086
  kill -TERM $kids "$owner" 2>/dev/null
  sleep 2
  # shellcheck disable=SC2086
  kill -KILL $kids "$owner" 2>/dev/null
  sleep 1
  # Wave C (audit M5a): a kill that did not take keeps the lock and starts nothing. Deleting the lock left the hung
  # PROMPIT unnamed for the next run, and the restart put a second one beside it.
  # A zombie (state Z, ended and not yet reaped by its parent) is gone.
  if [ -d "/proc/$owner" ] && [ "$(sed 's/.*) //' "/proc/$owner/stat" 2>/dev/null | cut -d' ' -f1)" != "Z" ]; then
    note "kill did not take; leaving it for a person (the lock is kept and nothing is restarted)"; exit 0
  fi
  note "killed"
  rm -f "$LOCK"
else
  if [ -z "$age_s" ]; then why="no liveness file"; else why="liveness $age min old"; fi
  note "DEAD: $why, no live pid"
fi

if [ "$RESTART" = 1 ]; then
  if [ ! -f "$INSTALL/prompit.sh" ]; then note "cannot restart: no prompit.sh in $INSTALL"; exit 0; fi
  # Wave C (audit M5c): never a second PROMPIT beside a process that still holds the port (one this watchdog could not
  # name as PROMPIT, a hung one after a clock step, or anyone's): it would refuse to start anyway.
  if [ -n "$port" ] && [ -n "$(listen_inodes "$port")" ]; then note "not restarting: port $port is still held; leaving it for a person"; exit 0; fi
  note "restarting: $INSTALL/prompit.sh --no-open"
  # Its own transient unit: this watchdog runs as a oneshot service, and
  # whatever a oneshot starts is ended with it when it exits.
  if [ -x /usr/bin/systemd-run ]; then
    /usr/bin/systemd-run --user --collect --quiet --unit="prompit-app-$now" --working-directory="$INSTALL" -- /bin/sh "$INSTALL/prompit.sh" --no-open
  else
    (cd "$INSTALL" && setsid sh ./prompit.sh --no-open >/dev/null 2>&1 &)
  fi
fi
