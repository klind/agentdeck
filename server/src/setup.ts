import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { checkRemoteSetup, remoteEnabled, remoteTarget } from "./remote.js";

/**
 * Live requirements checklist for the header's setup popover: each entry is
 * actually probed, not assumed, so the UI can show what's broken and how to
 * fix it.
 */
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

export interface SetupCheck {
  id: string;
  label: string;
  status: "ok" | "fail" | "optional";
  detail: string;
  fix?: string;
}

function localClaudeVersion(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(CLAUDE_BIN, ["--version"], { timeout: 8_000 }, (err, stdout) =>
      resolve(err ? undefined : stdout.trim()),
    );
  });
}

function readSettings(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function runChecks(): Promise<SetupCheck[]> {
  const checks: SetupCheck[] = [];
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const settings = readSettings();

  // local sessions: transcripts are the roster's source of truth
  const projectsDir = path.join(configDir, "projects");
  checks.push({
    id: "transcripts",
    label: "Local session transcripts",
    status: fs.existsSync(projectsDir) ? "ok" : "fail",
    detail: "Source of the Local Agents table — covers CLI and desktop app sessions.",
    fix: `Run any Claude Code session once; ${projectsDir} is created automatically.`,
  });

  // statusline: exact cost / context % / lines for local sessions
  const statusLine = settings?.statusLine as { command?: string } | undefined;
  const hasStatusline =
    typeof statusLine?.command === "string" && statusLine.command.includes("statusline");
  checks.push({
    id: "statusline",
    label: "Statusline reporting",
    status: hasStatusline ? "ok" : "fail",
    detail: "Feeds exact cost, context % and lines for local sessions (Context column).",
    fix: 'Add to ~/.claude/settings.json: "statusLine": { "type": "command", "command": "<this repo>/scripts/statusline.sh" }. New sessions pick it up on start.',
  });

  // local CLI: used to enrich live state via `claude agents --json`
  const version = await localClaudeVersion();
  checks.push({
    id: "claude",
    label: "Claude Code CLI",
    status: version ? "ok" : "fail",
    detail: version
      ? `${version} — enriches live state of local background agents.`
      : "claude binary not found on PATH.",
    fix: "Install Claude Code, or set CLAUDE_BIN in .env to its full path.",
  });

  // Mac Studio (optional, personal): only probed when REMOTE_AGENT_HOST is set
  if (remoteEnabled()) {
    const remote = await checkRemoteSetup();
    checks.push({
      id: "ssh",
      label: "SSH access to Mac Studio",
      status: remote.ssh ? "ok" : "fail",
      detail: `${remoteTarget()} (key-based, non-interactive BatchMode). Required for the whole Mac Studio panel.`,
      fix: remote.ssh
        ? undefined
        : `Add your public key to the agent account: ssh-copy-id ${remoteTarget()}. Last error: ${remote.error ?? "unknown"}`,
    });
    checks.push({
      id: "remote-auth",
      label: "Claude authenticated on Mac Studio",
      status: remote.ssh ? (remote.auth ? "ok" : "fail") : "fail",
      detail: "The Studio's claude must hold a valid token, required to start/stop agents and read usage.",
      fix: `ssh -t ${remoteTarget()} '$HOME/.local/bin/claude /login'`,
    });
  }

  // hooks: optional, enriches the event stream
  const hooksStr = JSON.stringify(settings?.hooks ?? {});
  const hasHooks = hooksStr.includes("localhost:4000") || hooksStr.includes("127.0.0.1:4000");
  checks.push({
    id: "hooks",
    label: "Lifecycle hooks (optional)",
    status: hasHooks ? "ok" : "optional",
    detail: "Claude Code POSTs session events to this server — adds the 'hook' feed to the event stream.",
    fix: "Merge claude-hooks.example.json (repo root) into ~/.claude/settings.json.",
  });

  return checks;
}

let cache: { ts: number; data: SetupCheck[] } | undefined;
const TTL_MS = 2 * 60_000;

export function registerSetupRoutes(app: Express): void {
  app.get("/setup/check", async (req: Request, res: Response) => {
    if (req.query.fresh !== "1" && cache && Date.now() - cache.ts < TTL_MS) {
      res.json({ checks: cache.data, ts: cache.ts, cached: true });
      return;
    }
    const data = await runChecks();
    cache = { ts: Date.now(), data };
    res.json({ checks: data, ts: cache.ts, cached: false });
  });
}
