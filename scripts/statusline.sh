#!/bin/sh
# Claude Code statusline wrapper. Prints the usual status line AND forwards the
# full statusline JSON (exact cost, lines, context %) to the agentdeck server
# so the dashboard can show the same numbers as the terminal.
#
# Configure in ~/.claude/settings.json:
#   "statusLine": { "type": "command", "command": "/absolute/path/to/agentdeck/scripts/statusline.sh" }
# Needs `jq` and `curl`.

input=$(cat)

# Fire-and-forget; never block or fail the status line if the server is down.
printf '%s' "$input" | curl -s -m 1 -X POST \
  -H 'Content-Type: application/json' -d @- \
  http://localhost:4000/statusline >/dev/null 2>&1 &

printf '%s' "$input" | jq -r '"[\(.model.display_name)] \(.context_window.used_percentage // 0)% ctx | +\(.cost.total_lines_added // 0)/-\(.cost.total_lines_removed // 0) lines | $\(.cost.total_cost_usd // 0 | tostring | .[0:5])"'
