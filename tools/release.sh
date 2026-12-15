#!/bin/bash
# tools/release.sh <version, e.g. 0.2.0.0> "<what changed>"
# Builds and tests a release and updates manifest.json. Publishes nothing. Needs Docker.
# BASE_URL and MANIFEST can be overridden to test against a local repository.
set -euo pipefail
cd "$(dirname "$0")/.."
V=$1 NOTES=$2 JF=12.4.0 ABI=12.4.0.0
[[ $V =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "The version needs four numbers, like 0.2.0.0"; exit 2; }
BASE=${BASE_URL:-https://github.com/DobeMG/jellyfin-plugin-disc-menus/releases/download/v$V}
export MSYS_NO_PATHCONV=1
W=$(pwd -W 2>/dev/null || pwd)
tool() { docker run --rm -v "$W:/work" "$@"; }
docker build -q -t discmenus-build -f docker/Dockerfile.build docker
[ -f native/deps/win-x64/lib/libdvdnav.a ] || tool discmenus-build bash native/build-deps.sh
tool discmenus-build bash native/build.sh
[ -f "test/media/Harbor Test Disc.iso" ] || tool discmenus-build python3 test/make_disc.py
tool discmenus-build python3 test/nav_test.py native/bin/linux-x64/discnav "test/media/Harbor Test Disc.iso" | tail -1
rm -rf plugin/bin plugin/obj dist/publish
tool -v discmenus-nuget:/root/.nuget -w /work/plugin mcr.microsoft.com/dotnet/sdk:10.0 \
  dotnet publish -c Release -p:JellyfinVersion=$JF -p:Version=$V -o /work/dist/publish -nologo -v q
tool discmenus-build python3 tools/package.py dist/publish dist/release "$V" $ABI "$BASE" "${MANIFEST:-manifest.json}" "$NOTES"
cp native/src/*.tar.xz dist/release/
ls -la dist/release
