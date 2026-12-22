#!/bin/sh
# patchelf for linuxdeploy (AppImage), set through $PATCHELF.
#
# linuxdeploy rewrites the RPATH of every executable it bundles. The LazyBro
# agent is a Bun AOT executable, and patchelf corrupts it: the bundle builds,
# but the agent no longer starts (ENOEXEC). It only needs glibc, so it is left
# as compiled. linuxdeploy's strip cannot read it either: set NO_STRIP=1 too.
set -eu

for file; do :; done
case "${file:-}" in
  */usr/bin/lazybro)
    if [ "$1" = "--set-rpath" ]; then
      echo "linuxdeploy-patchelf: leaving $file untouched" >&2
      exit 0
    fi
    ;;
esac

# Inside its AppImage, linuxdeploy ships the patchelf it was tested with.
if [ -n "${APPDIR:-}" ] && [ -x "$APPDIR/usr/bin/patchelf" ]; then
  exec "$APPDIR/usr/bin/patchelf" "$@"
fi
exec patchelf "$@"
