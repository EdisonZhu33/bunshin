#!/usr/bin/env bash
# Run after build-app.mjs. WIN_HOST names the ssh alias for Windows' WSL, or `local` when this
# script itself runs inside that WSL (no copies over the network then).
set -euo pipefail
cd "$(dirname "$0")/../../.."
version=$(node -p "require('./package.json').version")
dist=dist/release/$version
host=${WIN_HOST:-win}
node_version=v24.23.0
file=node-$node_version-win-x64.zip
local_work=$(mktemp -d)
remote_work=
cleanup() {
  rm -rf -- "$local_work"
  if [[ $remote_work == /mnt/c/*/bunshin-iscc.* ]]; then
    rsh "rm -rf -- '$remote_work'"
  fi
}
trap cleanup EXIT
if [[ $host == local ]]; then
  rsh() { bash -c "$1"; }
  rcp_to() { cp -- "${@:1:$#-1}" "${@: -1}"; }
  rcp_from() { cp -- "$1" "$2"; }
else
  rsh() { ssh "$host" "$1"; }
  rcp_to() { local d=${@: -1}; scp "${@:1:$#-1}" "$host:$d"; }
  rcp_from() { scp "$host:$1" "$2"; }
fi
[[ -f "$dist/app/bin/bunshin.mjs" ]]
# Refuse a stale app staged before the installer changed.
cmp install/install.ps1 "$dist/install.ps1"
remote_work=$(rsh 'cd /mnt/c && t=$(wslpath "$(/mnt/c/Windows/System32/cmd.exe /d /c echo %TEMP% | tr -d "\r")"); mktemp -d "$t/bunshin-iscc.XXXXXXXX"')
[[ $remote_work == /mnt/c/*/bunshin-iscc.* && $remote_work != *"'"* ]]
# Downloads and the Windows engine are reused between builds (BUNSHIN_RELEASE_CACHE).
# NODE_DIST_MIRROR only changes where the zip comes from: the checksum is nodejs.org's own.
cache=${BUNSHIN_RELEASE_CACHE:-$HOME/.cache/bunshin-release}
mirror=${NODE_DIST_MIRROR:-https://nodejs.org/dist}
mkdir -p "$cache"
curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$local_work/SHASUMS256.txt"
node_ok() { (cd "$cache" && grep -F "  $file" "$local_work/SHASUMS256.txt" | sha256sum -c - >/dev/null 2>&1); }
if ! node_ok; then
  curl -fsSL --retry 2 "${mirror%/}/$node_version/$file" -o "$cache/$file.part"
  mv "$cache/$file.part" "$cache/$file"
fi
node_ok
cp "$cache/$file" "$local_work/$file"
engine_key=$( (ls engine/package-*.json engine/package-lock-*.json | LC_ALL=C sort | xargs cat; echo win-x64) | sha256sum | cut -c1-16)
cached_engine=$cache/engine-win-x64-$engine_key.tgz
tar -czf - "$dist/app" "$dist/install.ps1" "$dist/uninstall.ps1" scripts/release/windows scripts/release/build-engine.mjs src engine package.json |
  rsh "cd '$remote_work' && tar -xzf -"
rcp_to "$local_work/$file" "$local_work/SHASUMS256.txt" "$remote_work/"
if [[ -f $cached_engine ]]; then
  echo "engine: reusing $cached_engine"
  rcp_to "$cached_engine" "$remote_work/engine-win-x64.tgz"
  engine_arg="-Engine engine-win-x64.tgz"
else
  engine_arg="-SaveEngine engine-win-x64.tgz"
fi
rsh "cd '$remote_work' && /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/release/windows/build-windows.ps1 -Dist '$dist' -NodeZip '$file' -Checksums SHASUMS256.txt $engine_arg"
if [[ ! -f $cached_engine ]]; then
  rcp_from "$remote_work/engine-win-x64.tgz" "$cached_engine.part" && mv "$cached_engine.part" "$cached_engine"
fi
exe=bunshin-setup-$version.exe
rcp_from "$remote_work/$dist/$exe" "$local_work/$exe"
mv "$local_work/$exe" "$dist/$exe"
node scripts/release/add-asset.mjs "$dist/$exe"
sha256sum "$dist/$exe"
