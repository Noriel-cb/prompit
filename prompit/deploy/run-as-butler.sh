#!/bin/sh
# Start PROMPIT as the dedicated butler user (v12.12), the counterpart of
# run-as-butler.bat. sudo asks for YOUR password; nothing here stores it.
# Pass the install folder, or edit the default once.
#   sh run-as-butler.sh /opt/prompit
INSTALL="${1:-/opt/prompit}"
BUTLER=prompit-butler
if [ ! -f "$INSTALL/prompit.sh" ]; then
  echo "[X] $INSTALL/prompit.sh not found. Pass the install folder: sh run-as-butler.sh /path/to/prompit"
  exit 1
fi
echo "Starting PROMPIT as $BUTLER from $INSTALL ..."
# --no-open: that user has no desktop to open a browser in. Copy the URL it
# prints into your own browser.
exec sudo -u "$BUTLER" -H sh -c 'cd "$1" && whoami && exec sh ./prompit.sh --no-open' prompit-butler "$INSTALL"
