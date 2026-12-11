#!/usr/bin/env bash
set -euo pipefail
sw_vers
cd "$RUNNER_TEMP"
mkdir -p taskdesk-release driver-release
fetch() {
  curl -fLSs --retry 3 --max-time 120 "$1/$2" -o "$2"
}
taskdesk='https://github.com/taskdeskdev/taskdesk/releases/download/desktop-v0.5.139'
driver='https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.6'
(
  cd taskdesk-release
  fetch "$taskdesk" SHA256SUMS
  fetch "$taskdesk" Taskdesk-darwin-x64.zip
  grep 'Taskdesk-darwin-x64.zip$' SHA256SUMS | shasum -a 256 -c -
  ditto -x -k Taskdesk-darwin-x64.zip unpack
  app=$(find unpack -name Taskdesk.app -type d -prune | head -1)
  test -n "$app"
  test ! -e /Applications/Taskdesk.app
  sudo ditto "$app" /Applications/Taskdesk.app
  codesign --verify --deep --strict -R '=identifier "dev.taskdesk.app" and anchor apple generic' /Applications/Taskdesk.app
  defaults read /Applications/Taskdesk.app/Contents/Info CFBundleVersion
)
(
  cd driver-release
  fetch "$driver" SHA256SUMS
  asset=cua-driver-rs-0.73.6-darwin-universal.tar.gz
  fetch "$driver" "$asset"
  grep "${asset}$" SHA256SUMS | shasum -a 256 -c -
  mkdir unpack
  tar -xzf "$asset" -C unpack
  app=$(find unpack -name CuaDriver.app -type d -prune | head -1)
  test -n "$app"
  test ! -e /Applications/CuaDriver.app
  sudo ditto "$app" /Applications/CuaDriver.app
  codesign --verify --deep --strict -R '=identifier "com.trycua.driver" and anchor apple generic and certificate leaf[subject.OU] = "YCK386LBJ7"' /Applications/CuaDriver.app
  defaults read /Applications/CuaDriver.app/Contents/Info CFBundleShortVersionString
)

