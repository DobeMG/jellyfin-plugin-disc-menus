#!/bin/bash
# Builds static libdvdread + libdvdnav for linux-x64 and win-x64 into native/deps/<rid>.
set -euo pipefail
cd "$(dirname "$0")"
READ=7.1.1 NAV=7.0.0 ROOT=$PWD
mkdir -p src deps; cd src
for p in libdvdread:$READ libdvdnav:$NAV; do
  n=${p%:*} v=${p#*:} f=${p%:*}-${p#*:}.tar.xz
  [ -f $f ] || { curl -fsSLO https://download.videolan.org/pub/videolan/$n/$v/$f; curl -fsSLO https://download.videolan.org/pub/videolan/$n/$v/$f.sha256; }
  sha256sum -c $f.sha256
  mkdir -p /tmp/src; tar xf $f -C /tmp/src
done
for rid in linux-x64 linux-arm64 win-x64; do
  P=$ROOT/deps/$rid X=""; [ $rid = win-x64 ] && X="--cross-file $ROOT/mingw64.ini"
  [ $rid = linux-arm64 ] && X="--cross-file $ROOT/aarch64.ini"
  for d in libdvdread-$READ libdvdnav-$NAV; do
    PKG_CONFIG_LIBDIR=$P/lib/pkgconfig meson setup /tmp/b/$rid/$d /tmp/src/$d $X --prefix $P --libdir lib \
      --default-library static --buildtype release >/tmp/log 2>&1 || { tail -40 /tmp/log; exit 1; }
    ninja -C /tmp/b/$rid/$d install >/tmp/log 2>&1 || { tail -40 /tmp/log; exit 1; }
  done
  ls $P/lib
done
