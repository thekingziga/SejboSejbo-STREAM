#!/bin/sh
# The graphics card belongs to a group whose number differs per machine, so join it before dropping root.
if [ "$(id -u)" != 0 ]; then exec "$@"; fi
groups=node
for device in /dev/dri/renderD*; do
  [ -e "$device" ] && groups="$groups,$(stat -c %g "$device")"
done
exec setpriv --reuid=node --regid=node --groups="$groups" -- "$@"
