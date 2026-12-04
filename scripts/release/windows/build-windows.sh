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
curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/$file" -o "$local_work/$file"
curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$local_work/SHASUMS256.txt"
(cd "$local_work" && grep -F "  $file" SHASUMS256.txt | sha256sum -c -)
tar -czf - "$dist/app" "$dist/install.ps1" "$dist/uninstall.ps1" scripts/release/windows scripts/release/build-engine.mjs src engine package.json |
  rsh "cd '$remote_work' && tar -xzf -"
rcp_to "$local_work/$file" "$local_work/SHASUMS256.txt" "$remote_work/"
rsh "cd '$remote_work' && /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/release/windows/build-windows.ps1 -Dist '$dist' -NodeZip '$file' -Checksums SHASUMS256.txt"
exe=bunshin-setup-$version.exe
rcp_from "$remote_work/$dist/$exe" "$local_work/$exe"
mv "$local_work/$exe" "$dist/$exe"
node scripts/release/add-asset.mjs "$dist/$exe"
sha256sum "$dist/$exe"
