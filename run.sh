#!/bin/sh
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node=$(command -v node)
case "$node" in
  /*) ;;
  *) echo 'A trusted Node installation must be on PATH.' >&2; exit 2 ;;
esac
exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C LC_ALL=C "$node" "$dir/main.mjs" "$@"
