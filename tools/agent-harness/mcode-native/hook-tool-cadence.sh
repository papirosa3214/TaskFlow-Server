#!/bin/sh
# PostToolUse hook: counts tool calls per session and, every Nth call, adds
# a short reminder to the agent's context. Exit code 2 on PostToolUse does
# not block the tool that already ran; it delivers stderr as context.

set -u

N=${MINIMAX_NUDGE_EVERY:-4}

payload=$(cat 2>/dev/null || true)

session=$(printf '%s' "$payload" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
[ -n "$session" ] || session="default"

data_dir=${MINIMAX_HOOKS_DATA:-${TMPDIR:-/tmp}}
mkdir -p "$data_dir" 2>/dev/null || exit 0

count_file="$data_dir/tool_calls.$session"

count=0
if [ -f "$count_file" ]; then
  count=$(cat "$count_file" 2>/dev/null || echo 0)
  case "$count" in
    ''|*[!0-9]*) count=0 ;;
  esac
fi

count=$((count + 1))
echo "$count" > "$count_file" 2>/dev/null || exit 0

if [ "$N" -gt 0 ] && [ $((count % N)) -eq 0 ]; then
  echo "Reminder: that was $count single tool calls this session. Batch the remaining exploration into ONE program run instead of more one-shot calls. Prefer search/read_many/outline over reading files one at a time, and load a matching skill if one covers the task." >&2
  exit 2
fi

exit 0
