# agentdeck

A small **local** dashboard for your coding agents and the repos they work in: live agent
sessions on one side, branches and worktrees on the other. It currently works with
**Claude Code**: it reads data that Claude Code already writes on your machine and pushes live
updates to a React app over WebSocket. Nothing is sent to any cloud service.

What you get:
- **Agent roster:** every Claude Code session on this machine, with state (working, waiting,
  idle), model, branch, title and last prompt.
- **Usage and cost:** tokens, estimated cost, context window usage and turn count per session.
- **Live activity:** which tool is running, queued messages, errors, subagents.
- **Session drill-down:** click a session for its details.
- **Projects overview:** branches and worktrees of every repo a session has worked in.
- **Account quota bars:** your 5-hour and 7-day rate-limit usage in the header.
- **Setup checklist:** a header popover that checks what is configured and tells you how to fix
  what is not.

## Requirements

- **macOS** (Linux mostly works, but the quota bars read the macOS Keychain first)
- **Node.js 22 or newer** and npm
- **Claude Code** installed, logged in, and on your `PATH` (`claude --version` works)
- Optional: **`gh`** (GitHub CLI) for PR info in the Projects overview, **`jq`** and **`curl`**
  for the statusline script

## Install and run

```bash
git clone https://github.com/klind/agentdeck.git
```

```bash
cd agentdeck
```

```bash
npm install
```

```bash
npm start
```

Then open **http://localhost:4000**.

`npm start` builds the web app and runs one server on port 4000 that serves both the dashboard
and its data. Sessions appear as soon as you use Claude Code. Stop it with Ctrl+C.

### Keep it running in the background (macOS)

To have it start at login and restart if it crashes, install it as a launchd service:

```bash
npm run service:install
```

It runs `npm start` from your clone with the `PATH` of the shell you installed it from (so it
finds `node`, `claude`, `git` and `gh`), and logs to `~/Library/Logs/agentdeck.log`.

| Command | What it does |
|---|---|
| `npm run service:status` | shows whether it is running |
| `npm run service:logs` | follows the log |
| `npm run service:restart` | rebuilds and restarts, for example after `git pull` |
| `npm run service:uninstall` | stops it and removes it |

If you later install `claude` or `gh` somewhere new, run `npm run service:install` again so the
service picks up your new `PATH`.

### Working on the code

```bash
npm run dev
```

Then open **http://localhost:5173**. This runs the server on port 4000 with auto-restart and the
web app on port 5173 with hot reload. Port 5173 must be free: the server only accepts the dev UI
from that port, so Vite stops with an error instead of picking another one. Stop the background
service first if it is installed, since both use port 4000.

## Optional extras

All three are optional. The setup checklist in the dashboard header shows which ones are on.

### 1. Statusline (exact cost and context %)

Makes the dashboard show the same cost and context numbers as your terminal. Add this to
`~/.claude/settings.json`, using the absolute path to your clone:

```json
"statusLine": { "type": "command", "command": "/absolute/path/to/agentdeck/scripts/statusline.sh" }
```

New Claude Code sessions pick it up when they start. The script needs `jq` and `curl`.

### 2. Lifecycle hooks (richer event stream)

Merge the `hooks` block from [`claude-hooks.example.json`](./claude-hooks.example.json) into
`~/.claude/settings.json` (or a project's `.claude/settings.json`). Claude Code then POSTs session,
tool and subagent events to the server. If you already have hooks, add these entries next to
yours instead of replacing them.

### 3. Settings in `.env`

Copy [`.env.example`](./.env.example) to `.env` in the repo root and uncomment what you need.
Everything has a working default. The most useful ones:

| Variable | Default | Use it when |
|---|---|---|
| `CLAUDE_BIN` | `claude` | `claude` is not on the server's `PATH` |
| `GH_BIN` | `gh` | `gh` is installed somewhere unusual |
| `PORT` | `4000` | port 4000 is taken (also change the port in the statusline script and hooks; for `npm run dev`, set `VITE_API_URL` and `VITE_WS_URL` too) |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | your Claude config lives elsewhere |

There is also an optional remote Mac panel (`REMOTE_AGENT_HOST`, `REMOTE_AGENT_USER`) for driving
agents on another machine over ssh. It stays hidden unless you set `REMOTE_AGENT_HOST`; most people
can ignore it.

## Other commands

```bash
npm run dev:server   # server only (port 4000, restarts on code changes)
npm run dev:client   # web app only (port 5173)
npm run build        # build both without starting
npm test             # server tests
```

## How it works

```
Claude Code ──HTTP hooks──┐
  claude agents --json ────┤                          ┌─ per-session aggregator
  ~/.claude/projects/*.jsonl┤──► Node/Express server ──┤  (tokens, cost, activity…)
  statusline / OTLP ───────┘         │                 └─ merges into agent cards
                                     └── WebSocket ──► React (Vite + Tailwind)
```

- **client/**: React 19, Vite, Tailwind v4 (TypeScript)
- **server/**: Node, Express, `ws` (TypeScript, ESM; `tsx` in dev, compiled with `tsc` for `npm start`)

### Data feeds

| Feed | Source | Setup |
|---|---|---|
| Poller | runs `claude agents --json` every 2 s for the roster | automatic |
| Transcript tailer | tails `~/.claude/projects/**/*.jsonl` for activity, tokens and cost | automatic |
| Statusline | `scripts/statusline.sh` POSTs exact cost and context % | optional, see above |
| HTTP hooks | Claude Code POSTs lifecycle events to `/hooks/:event` | optional, see above |
| OTEL receiver | OTLP/HTTP at `/otel/v1/*` (acknowledges and summarizes only) | optional, env vars in `.env.example` |

Each transcript line carries a `sessionId` that matches the one from `claude agents --json`, so
[`server/src/sessionStore.ts`](./server/src/sessionStore.ts) builds per-session state from the
transcript and merges it onto each agent card. On startup the tailer reads each active session's
full history once for accurate totals, then follows new lines. Only new lines appear in the event
stream.

### Cost estimation

Costs are **estimates** from the `PRICING` table in
[`server/src/sessionStore.ts`](./server/src/sessionStore.ts), based on the
[official pricing page](https://platform.claude.com/docs/en/about-claude/pricing). Cache reads are
billed at 0.1× input and cache writes at 1.25× input (the 5-minute rate). Models missing from the
table show a partial cost marked `≥$`. When the statusline is set up, its exact cost is used instead.

## Known limitations

- **No per-session stop.** The Claude daemon supervises background sessions and restarts any
  process you kill, and `claude daemon stop` stops all of them. So the dashboard does not offer a
  kill button.
- **Background sessions show details only once they have a transcript.** Blocked sessions (for
  example one sitting in `/agents`) have none yet.
- **Local only by design.** The server listens on `127.0.0.1`, so other machines on your network
  can't reach it. It reads your local Claude data and can talk to your account's usage endpoint,
  so don't put it behind a proxy or tunnel.
