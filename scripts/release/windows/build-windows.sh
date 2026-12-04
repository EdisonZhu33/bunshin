#!/usr/bin/env bash
# Run after build-app.mjs. WIN_HOST names the ssh alias for Windows' WSL.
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
    ssh "$host" "rm -rf -- '$remote_work'"
  fi
}
trap cleanup EXIT
[[ -f "$dist/app/bin/bunshin.mjs" ]]
# Refuse a stale app staged before the installer changed.
cmp install/install.ps1 "$dist/install.ps1"
remote_work=$(ssh "$host" 'cd /mnt/c && t=$(wslpath "$(/mnt/c/Windows/System32/cmd.exe /d /c echo %TEMP% | tr -d "\r")"); mktemp -d "$t/bunshin-iscc.XXXXXXXX"')
[[ $remote_work == /mnt/c/*/bunshin-iscc.* && $remote_work != *"'"* ]]
curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/$file" -o "$local_work/$file"
curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$local_work/SHASUMS256.txt"
(cd "$local_work" && grep -F "  $file" SHASUMS256.txt | sha256sum -c -)
tar -czf - "$dist/app" "$dist/install.ps1" "$dist/uninstall.ps1" scripts/release/windows scripts/release/build-engine.mjs src engine package.json |
  ssh "$host" "cd '$remote_work' && tar -xzf -"
scp "$local_work/$file" "$local_work/SHASUMS256.txt" "$host:$remote_work/"
ssh "$host" "cd '$remote_work' && /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/release/windows/build-windows.ps1 -Dist '$dist' -NodeZip '$file' -Checksums SHASUMS256.txt"
exe=bunshin-setup-$version.exe
scp "$host:$remote_work/$dist/$exe" "$local_work/$exe"
mv "$local_work/$exe" "$dist/$exe"
node scripts/release/add-asset.mjs "$dist/$exe"
sha256sum "$dist/$exe"
