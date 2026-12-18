#!/usr/bin/env bash
# Main-agent APC watcher: block until listener spool grows, then exit.
# Exit wakes the main agent, which reads inbox, acts, acks, re-arms this.
set -euo pipefail
DIR="$HOME/.local/state/agentpeerchat"
SPOOL="$DIR/wakes.jsonl"; SEEN="$DIR/watcher-seen"; PIDF="$DIR/watcher.pid"
mkdir -p "$DIR"; echo $$ > "$PIDF"
seen=$(cat "$SEEN" 2>/dev/null || echo 0)
while true; do
  lines=$(wc -l < "$SPOOL" 2>/dev/null || echo 0)
  if [ "$lines" -gt "$seen" ]; then
    echo "$lines" > "$SEEN"; rm -f "$PIDF"
    echo "APC_NEW_EVENTS count=$((lines-seen)) spool_lines=$lines"
    exit 0
  fi
  sleep 1
done
