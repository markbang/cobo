#!/bin/sh
set -eu
cli=/mods/cobo/bin/cobo
case "$0" in
  */mods/cobo/.cohub/setup.sh) cli="${0%/.cohub/setup.sh}/bin/cobo" ;;
esac
exec "$cli" setup
