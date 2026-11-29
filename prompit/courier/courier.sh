#!/bin/sh
# PROMPIT courier launcher for Linux (v12.12), the counterpart of courier.bat.
# The DEPLOY panel fills in the three settings below when it sets the courier
# up; to run it by hand, edit them once.
#
#   PROMPIT_LOOP  the .prompit_loop folder beside prompit_server.ts (read only)
#   GOTIFY        host:port of your Gotify, the ONLY host this script may reach
#   DENO          the deno that runs the courier. DEPLOY writes the one PROMPIT
#                 itself runs on; left as "deno", PATH finds it
#
# The permission list is the point: the courier can read PROMPIT's alert
# stream and its own folder, write only its own folder, and reach only Gotify.
PROMPIT_LOOP="/opt/prompit/.prompit_loop"
GOTIFY="127.0.0.1:8090"
DENO="deno"
HERE="$(cd "$(dirname "$0")" && pwd)" || exit 1
cd "$HERE" || exit 1

# As a service (--service) it never waits: systemd restarts it a minute after
# it stops. Run by hand, an error stays readable for 30 seconds.
HOLD=1
[ "$1" = "--service" ] && HOLD=0
hold() { if [ "$HOLD" = 1 ]; then sleep 30; fi; }

if [ ! -f courier.json ]; then
  echo "[X] courier.json is missing. Copy courier.json.example to courier.json and fill it in."
  hold
  exit 1
fi
"$DENO" run --no-prompt --allow-import=127.0.0.1:1 --no-npm --allow-read="$PROMPIT_LOOP","$HERE" --allow-write="$HERE" --allow-net="$GOTIFY" courier.ts
RC=$?
hold
exit $RC
