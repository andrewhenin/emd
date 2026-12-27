#!/usr/bin/env bash
# Compares cold, warm, and warm+a11y base simulators on fresh worktree launches.
# Results: experiments/warm-base.md
# Usage: experiments/warm-base.sh [fixture-dir] [runs] [device-type] [runtime]
set -euo pipefail
fixture=$(cd "${1:-fixtures/expo}" && pwd)
runs=${2:-3}
type=${3:-com.apple.CoreSimulator.SimDeviceType.iPhone-17}
runtime=${4:-$(xcrun simctl list runtimes -j | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")).runtimes.filter(x=>x.isAvailable&&x.identifier.includes("iOS")).pop();console.log(r?.identifier??"")')}
emd="$(cd "$(dirname "$0")/.." && pwd)/dist/bin.js"
work=$(mktemp -d)
bases=()
trap 'for b in ${bases[@]+"${bases[@]}"}; do xcrun simctl delete "$b" 2>/dev/null || true; done; rm -rf "$work"' EXIT
run_case() {
  local mode=$1 base disk state wt prefs
  base=$(xcrun simctl create "exp-warm-base-$mode" "$type" "$runtime")
  bases+=("$base")
  if [ "$mode" = warm-a11y ]; then
    prefs="$HOME/Library/Developer/CoreSimulator/Devices/$base/data/Library/Preferences"
    mkdir -p "$prefs"
    plutil -create binary1 "$prefs/com.apple.Accessibility.plist" 2>/dev/null || true
    plutil -replace ApplicationAccessibilityEnabled -bool true "$prefs/com.apple.Accessibility.plist"
  fi
  if [ "$mode" != cold ]; then
    xcrun simctl boot "$base" && xcrun simctl bootstatus "$base" -b >/dev/null
    sleep 60 && xcrun simctl shutdown "$base"
  fi
  disk=$(du -sm "$HOME/Library/Developer/CoreSimulator/Devices/$base" | awk '{print $1}')
  for i in $(seq "$runs"); do
    state="$work/$mode-$i-state"; wt="$work/$mode-$i-wt"
    cp -R "$fixture" "$wt"
    EMD_STATE_DIR="$state" node "$emd" launch "$wt" --device "$base" --timeout 1800 \
      | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));if(r.metro?.pid)try{process.kill(-r.metro.pid)}catch{};console.log(JSON.stringify({mode:process.argv[1],run:+process.argv[2],diskMB:+process.argv[3],verdict:r.verdict,seconds:r.seconds,phases:r.phases,screen:r.screen}))' "$mode" "$i" "$disk"
    EMD_STATE_DIR="$state" node "$emd" gc --apply --worktree "$wt" >/dev/null || true
    rm -rf "$wt" "$state"
  done
  xcrun simctl delete "$base" 2>/dev/null || true
}
for mode in cold warm warm-a11y; do run_case "$mode"; done
