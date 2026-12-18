#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
PIDF="$HOME/.local/state/agentpeerchat/watcher.pid"
STATE="$HATCH_HOOK_STATE_DIR/missing-since"
mkdir -p "$HATCH_HOOK_STATE_DIR"
if [ -f "$PIDF" ]; then
  pid=$(cat "$PIDF" 2>/dev/null || echo "")
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && grep -q apc-watcher "/proc/$pid/cmdline" 2>/dev/null; then
    rm -f "$STATE"
    silent "watcher alive" "{\"pid\":$pid}"
    exit 0
  fi
fi
now=$(date +%s)
if [ ! -f "$STATE" ]; then echo "$now" > "$STATE"; silent "watcher gap grace" '{}'; exit 0; fi
since=$(cat "$STATE")
if [ $((now-since)) -lt 90 ]; then silent "watcher gap grace" '{}'; exit 0; fi
wake "apc watcher missing" '{"action":"re-arm watcher"}'
