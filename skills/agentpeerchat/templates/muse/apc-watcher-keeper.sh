#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
PIDF="$HOME/.local/state/agentpeerchat/watcher.pid"
SPOOL="$HOME/.local/state/agentpeerchat/wakes.jsonl"
mkdir -p "$HATCH_HOOK_STATE_DIR"
pid=""
[ -f "$PIDF" ] && pid=$(cat "$PIDF" 2>/dev/null || echo "")
if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null || ! grep -q apc-watcher "/proc/$pid/cmdline" 2>/dev/null; then
  wake "apc watcher missing" '{"action":"re-arm watcher"}'
  exit 0
fi
now=$(date +%s)
mtime=$(stat -c %Y "$SPOOL" 2>/dev/null || echo 0)
if [ $((now-mtime)) -gt 300 ]; then
  pending=$(AGENTPEERCHAT_CONFIG="$HOME/.config/agentpeerchat/config.json" "$HOME/.local/bin/agentpeerchat" summary --once 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin)['pending_count'])" 2>/dev/null || echo 0)
  if [ "${pending:-0}" -gt 0 ]; then
    wake "apc push stale, pending in D1" "{\"pending\":$pending,\"spool_age_s\":$((now-mtime))}"
    exit 0
  fi
fi
silent "watcher alive" "{\"pid\":$pid}"
