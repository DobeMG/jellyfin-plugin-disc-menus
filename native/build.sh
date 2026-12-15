#!/bin/bash
# Compiles discnav for each platform into native/bin/<rid>.
set -euo pipefail
cd "$(dirname "$0")"
for rid in linux-x64 linux-arm64 win-x64; do
  mkdir -p bin/$rid; D=deps/$rid; CC=gcc OUT=discnav L="-lpthread -ldl"
  [ $rid = win-x64 ] && CC=x86_64-w64-mingw32-gcc OUT=discnav.exe L="-static -lshell32 -lpthread"
  [ $rid = linux-arm64 ] && CC=aarch64-linux-gnu-gcc
  $CC -O2 -Wall -Wextra -Wno-attributes -std=gnu11 -I$D/include discnav.c -o bin/$rid/$OUT $D/lib/libdvdnav.a $D/lib/libdvdread.a $L -s
done
ls -la bin/*
