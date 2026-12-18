#!/bin/sh
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node=$(command -v node)
case "$node" in
  /*) ;;
  *) echo 'A trusted Node installation must be on PATH.' >&2; exit 2 ;;
esac
# Drop credentials and proxy settings. Keep the account identity so the
# investigation worker can find its model key after this scrub. The watch
# profile does not name that file; the worker reads it once at start.
exec /usr/bin/env -i \
  PATH=/usr/bin:/bin \
  LANG=C \
  LC_ALL=C \
  "HOME=${HOME-}" \
  "XDG_CONFIG_HOME=${XDG_CONFIG_HOME-}" \
  "$node" "$dir/main.mjs" "$@"
