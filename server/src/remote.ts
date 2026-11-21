import { execFile, spawn } from "node:child_process";
import type { Express, Request, Response } from "express";
import { modelFlag, windowFor } from "./contextWindow.js";

/**
 * Remote agent control — the HTTP twin of the ~/bin devops-menu scripts.
 * Every operation shells out over ssh to the office Mac Studio and drives the
 * `claude` CLI there, mirroring start-agent / stop-agent / stop-all-agents /
 * list-agents (same name validation, same auth preflight).
 *
 * NOTE: these endpoints can start agents that skip permission prompts — they
 * are only as private as this server. Keep it bound to localhost.
 */
// Optional: the remote panel is off unless REMOTE_AGENT_HOST is set (in .env).
const REMOTE_HOST = process.env.REMOTE_AGENT_HOST?.trim() ?? "";
const REMOTE_USER = process.env.REMOTE_AGENT_USER?.trim() ?? "";
const SSH_TARGET = REMOTE_USER ? `${REMOTE_USER}@${REMOTE_HOST}` : REMOTE_HOST;

/** True when a remote host is configured; everything remote is skipped otherwise. */
export function remoteEnabled(): boolean {
  return REMOTE_HOST !== "";
}
// BatchMode: fail instead of hanging on a password prompt; ConnectTimeout so a
// sleeping/unreachable host errors in seconds, not minutes.
const SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
const CLAUDE = "$HOME/.local/bin/claude";

// Same allow-list the scripts enforce before anything reaches the remote shell.
const NAME_RE = /^[A-Za-z0-9._-]+$/;

// Replace the raw ssh network errors with a message that says what to do.
function sshError(stderr: string, fallback: string): Error {
  const msg = stderr.trim() || fallback;
  if (/could not resolve hostname/i.test(msg)) {
    return new Error("Can't reach the remote Mac: its host name doesn't resolve. Check your network or VPN and try again.");
  }
  if (/timed out|no route to host|connection refused/i.test(msg)) {
    return new Error("Can't reach the remote Mac. Check your network or VPN and that the Mac is awake.");
  }
  return new Error(msg);
}

function ssh(cmd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [...SSH_OPTS, SSH_TARGET, cmd],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(sshError(stderr, err.message));
        else resolve(stdout);
      },
    );
  });
}

async function listRemoteAgents(): Promise<unknown[]> {
  const out = await ssh(`${CLAUDE} agents --json`, 20_000);
  const data: unknown = JSON.parse(out);
  return Array.isArray(data) ? data : [];
}

/** Run a python script on the remote host (script via stdin, args via argv). */
function sshPython(script: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...SSH_OPTS, SSH_TARGET, "python3", "-", ...args], {
      timeout: timeoutMs,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(sshError(err, `ssh python exited ${code}`));
      else resolve(out);
    });
    child.stdin.write(script);
    child.stdin.end();
  });
}

// a subagent transcript written within this window is listed under its
// session (busy within SUB_LIVE_MS) — mirrors the local poller's roster windows
const SUB_LIVE_MS = 2 * 60_000;
const SUB_ACTIVE_MS = 10 * 60_000;

/**
 * Background agents render no status line, so context % is derived from the
 * transcript instead: the last assistant message's usage (input + cache reads
 * + cache writes) is the prompt footprint of the most recent API call.
 *
 * Alongside it go the hints windowFor() needs to pick the window: the model
 * attachment's full id (assistant lines drop the "[1m]" suffix), the job's
 * --model flag from ~/.claude/jobs/<id>/state.json, and the host default model
 * from ~/.claude/settings.json. Args are "<sessionId>:<jobId>".
 */
const LAST_USAGE_PY = `
import glob, json, os, sys, time
home = os.path.expanduser("~")
SUB_ACTIVE_S = ${SUB_ACTIVE_MS / 1000}
out = {"sessions": {}}
try:
    with open(os.path.join(home, ".claude/settings.json")) as fh:
        out["hostModel"] = json.load(fh).get("model")
except Exception:
    pass
for arg in sys.argv[1:]:
    sid, _, job = arg.partition(":")
    info = {}
    if job:
        try:
            with open(os.path.join(home, ".claude/jobs", job, "state.json")) as fh:
                st = json.load(fh)
            info["flags"] = st.get("respawnFlags")
            # the one-line status the Studio's TUI shows next to the job
            for k in ("detail", "intent"):
                if isinstance(st.get(k), str):
                    info[k] = st[k]
        except Exception:
            pass
        try:
            # last timeline entry dates the current detail
            tl = os.path.join(home, ".claude/jobs", job, "timeline.jsonl")
            with open(tl, "rb") as fh:
                fh.seek(max(0, os.path.getsize(tl) - 4096))
                last = fh.read().decode("utf-8", "ignore").strip().splitlines()[-1]
            info["detailAt"] = json.loads(last).get("at")
        except Exception:
            pass
    files = glob.glob(os.path.join(home, f".claude/projects/*/{sid}.jsonl"))
    if files:
        f = files[0]
        try:
            # the model attachment sits near the start (and again after a
            # /model switch) — scan the whole file, parsing only those lines
            with open(f, "r", encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if '"attachment"' not in line or '"model"' not in line:
                        continue
                    try:
                        att = json.loads(line).get("attachment") or {}
                    except Exception:
                        continue
                    if att.get("type") == "model":
                        mid = (att.get("identity") or {}).get("modelId")
                        if isinstance(mid, str):
                            info["transcriptModel"] = mid
            size = os.path.getsize(f)
            with open(f, "rb") as fh:
                fh.seek(max(0, size - 65536))
                data = fh.read().decode("utf-8", "ignore")
        except OSError:
            data = ""
        found = False
        for line in reversed(data.splitlines()):
            try:
                rec = json.loads(line)
            except Exception:
                continue
            t = rec.get("type")
            if t == "ai-title" and "title" not in info and isinstance(rec.get("aiTitle"), str):
                info["title"] = rec["aiTitle"]
            m = rec.get("message") or {}
            u = m.get("usage") if isinstance(m, dict) else None
            # a compaction newer than any assistant reply: its post-compact count
            # replaces the stale pre-compact usage until the next API call
            # /context output: the exact current total, newer than any reply
            cu = rec.get("contextUsage")
            if t == "system" and not found and isinstance(cu, dict) and cu.get("total_tokens"):
                found = True
                info["prompt"] = cu["total_tokens"]
            cm = rec.get("compactMetadata")
            if t == "system" and not found and rec.get("subtype") == "compact_boundary" and isinstance(cm, dict) and cm.get("postTokens"):
                found = True
                info["prompt"] = cm["postTokens"]
            if t == "assistant" and not found and isinstance(u, dict) and m.get("model") != "<synthetic>":
                found = True
                info["model"] = m.get("model")
                info["prompt"] = (
                    (u.get("input_tokens") or 0)
                    + (u.get("cache_read_input_tokens") or 0)
                    + (u.get("cache_creation_input_tokens") or 0)
                )
            if found and "title" in info:
                break
        # subagents the session spawned (Task tool) live beside its transcript;
        # only recently written ones are still running — same window as local
        subs = []
        now = time.time()
        for sf in glob.glob(os.path.join(os.path.dirname(f), sid, "subagents", "agent-*.jsonl")):
            try:
                st = os.stat(sf)
            except OSError:
                continue
            if now - st.st_mtime > SUB_ACTIVE_S:
                continue
            sub = {
                "id": os.path.basename(sf)[: -len(".jsonl")],
                "mtime": int(st.st_mtime * 1000),
                "birth": int(getattr(st, "st_birthtime", st.st_mtime) * 1000),
            }
            try:
                with open(sf[: -len(".jsonl")] + ".meta.json") as fh:
                    meta = json.load(fh)
                for k in ("agentType", "description"):
                    if isinstance(meta.get(k), str):
                        sub[k] = meta[k]
            except Exception:
                pass
            try:
                with open(sf, "rb") as fh:
                    fh.seek(max(0, st.st_size - 65536))
                    tail = fh.read().decode("utf-8", "ignore")
            except OSError:
                tail = ""
            for line in reversed(tail.splitlines()):
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                m = rec.get("message") or {}
                u = m.get("usage") if isinstance(m, dict) else None
                if rec.get("type") == "assistant" and isinstance(u, dict) and m.get("model") != "<synthetic>":
                    sub["model"] = m.get("model")
                    sub["prompt"] = (
                        (u.get("input_tokens") or 0)
                        + (u.get("cache_read_input_tokens") or 0)
                        + (u.get("cache_creation_input_tokens") or 0)
                    )
                    break
            subs.append(sub)
        if subs:
            info["subagents"] = sorted(subs, key=lambda x: x["birth"])
    if info:
        out["sessions"][sid] = info
print(json.dumps(out))
`;

interface RemoteUsageInfo {
  model?: string;
  prompt?: number;
  title?: string;
  transcriptModel?: string;
  flags?: unknown;
  detail?: string;
  intent?: string;
  detailAt?: string;
  subagents?: Array<{
    id: string;
    mtime: number;
    birth: number;
    agentType?: string;
    description?: string;
    model?: string;
    prompt?: number;
  }>;
}

async function attachContextPct(agents: unknown[]): Promise<void> {
  const ID_RE = /^[A-Za-z0-9-]+$/;
  const args = agents
    .map((a) => {
      const rec = a as Record<string, unknown>;
      if (typeof rec.sessionId !== "string" || !ID_RE.test(rec.sessionId)) return undefined;
      // background jobs live in ~/.claude/jobs/<id>; interactive sessions have none
      const job = rec.kind === "background" && typeof rec.id === "string" && ID_RE.test(rec.id) ? rec.id : "";
      return `${rec.sessionId}:${job}`;
    })
    .filter((s): s is string => s !== undefined);
  if (args.length === 0) return;
  try {
    const out = await sshPython(LAST_USAGE_PY, args, 20_000);
    const parsed = JSON.parse(out) as { sessions?: Record<string, RemoteUsageInfo>; hostModel?: unknown };
    const usage = parsed.sessions ?? {};
    const hostModel = typeof parsed.hostModel === "string" ? parsed.hostModel : undefined;
    for (const a of agents) {
      const rec = a as Record<string, unknown>;
      const u = typeof rec.sessionId === "string" ? usage[rec.sessionId] : undefined;
      if (!u) continue;
      if (u.prompt) {
        const { window, source } = windowFor({
          prompt: u.prompt,
          transcriptModel: u.transcriptModel,
          startModel: modelFlag(u.flags),
          hostModel,
        });
        rec.contextPct = Math.min(100, Math.round((u.prompt / window) * 100));
        rec.contextWindow = window;
        rec.contextWindowSource = source;
        rec.contextTokens = u.prompt;
        if (u.model) rec.model = u.model;
      }
      if (u.detail) rec.detail = u.detail;
      if (u.intent) rec.intent = u.intent;
      if (u.detailAt) rec.detailAt = u.detailAt;
      // for unnamed sessions (manual ssh ones) pass the transcript's AI title
      // along separately — the UI shows the session id, title as tooltip
      if (!rec.name && u.title) rec.title = u.title;
      if (u.subagents?.length) {
        rec.subagents = u.subagents.map((s) => {
          const age = Date.now() - s.mtime;
          const sub: Record<string, unknown> = {
            id: s.id,
            agentType: s.agentType,
            description: s.description,
            model: s.model,
            startedAt: s.birth,
            lastWriteAt: s.mtime,
            status: age <= SUB_LIVE_MS ? "working" : "idle",
          };
          if (s.prompt) {
            // same model as the parent: same window; otherwise judge alone
            const { window, source } =
              s.model && s.model === u.model && typeof rec.contextWindow === "number"
                ? { window: rec.contextWindow, source: rec.contextWindowSource }
                : windowFor({ prompt: s.prompt, transcriptModel: s.model, hostModel });
            sub.contextPct = Math.min(100, Math.round((s.prompt / window) * 100));
            sub.contextWindow = window;
            sub.contextWindowSource = source;
            sub.contextTokens = s.prompt;
          }
          return sub;
        });
      }
    }
  } catch {
    // context enrichment is best-effort — the list still works without it
  }
}

/** Mirror of start-agent's preflight: refuse to start when the daemon has no token. */
async function checkRemoteAuth(): Promise<void> {
  const lastAuth = await ssh(
    `source ~/.zshrc 2>/dev/null || true; ` +
      `${CLAUDE} agents --json >/dev/null 2>&1 || true; sleep 1; ` +
      `tail -50 $HOME/.claude/daemon.log 2>/dev/null | grep -E "auth:" | tail -1`,
    25_000,
  );
  if (lastAuth.includes("no token found")) {
    throw Object.assign(
      new Error(
        `remote auth is missing — re-authenticate on the host: ssh -t ${SSH_TARGET} '${CLAUDE} /login'`,
      ),
      { statusCode: 409 },
    );
  }
}

/** Host-level facts shown by `claude /status` — gathered headlessly. */
const ACCOUNT_PY = `
import json, os
out = {}
try:
    cfg = json.load(open(os.path.expanduser("~/.claude.json")))
    acct = cfg.get("oauthAccount") or {}
    out["email"] = acct.get("emailAddress")
    out["org"] = acct.get("organizationName")
except Exception:
    pass
try:
    st = json.load(open(os.path.expanduser("~/.claude/settings.json")))
    out["model"] = st.get("model")
except Exception:
    pass
print(json.dumps(out))
`;

/**
 * Account rate-limit usage — what the TUI's /usage screen shows. Fetched via
 * the OAuth usage endpoint, called ON the Studio so the token never leaves it.
 */
const USAGE_PY = `
import json, os, urllib.request
creds = json.load(open(os.path.expanduser("~/.claude/.credentials.json")))
tok = (creds.get("claudeAiOauth") or {}).get("accessToken")
req = urllib.request.Request(
    "https://api.anthropic.com/api/oauth/usage",
    headers={"Authorization": f"Bearer {tok}", "anthropic-beta": "oauth-2025-04-20"},
)
with urllib.request.urlopen(req, timeout=10) as r:
    print(r.read().decode())
`;

export interface QuotaWindow {
  pct: number;
  resetsAt?: string;
}

export interface RemoteUsage {
  session?: QuotaWindow;
  week?: QuotaWindow;
  weekSonnet?: QuotaWindow;
  weekOpus?: QuotaWindow;
}

let usageCache: { ts: number; data: RemoteUsage } | undefined;
const USAGE_TTL_MS = 60_000;

export async function getRemoteUsage(): Promise<RemoteUsage | undefined> {
  if (!remoteEnabled()) return undefined;
  if (usageCache && Date.now() - usageCache.ts < USAGE_TTL_MS) return usageCache.data;
  try {
    const raw = JSON.parse(await sshPython(USAGE_PY, [], 20_000)) as Record<
      string,
      { utilization?: number; resets_at?: string } | null
    >;
    const win = (k: string): QuotaWindow | undefined => {
      const w = raw[k];
      if (!w || typeof w.utilization !== "number") return undefined;
      return { pct: w.utilization, resetsAt: w.resets_at ?? undefined };
    };
    const data: RemoteUsage = {
      session: win("five_hour"),
      week: win("seven_day"),
      weekSonnet: win("seven_day_sonnet"),
      weekOpus: win("seven_day_opus"),
    };
    usageCache = { ts: Date.now(), data };
    return data;
  } catch {
    return undefined; // best-effort
  }
}

interface RemoteStatus {
  version?: string;
  email?: string;
  org?: string;
  model?: string;
  mcp?: { connected: number; needAuth: number; failed: number };
  ts: number;
}

let statusCache: RemoteStatus | undefined;
const STATUS_TTL_MS = 5 * 60_000;

async function getRemoteStatus(): Promise<RemoteStatus> {
  if (statusCache && Date.now() - statusCache.ts < STATUS_TTL_MS) return statusCache;

  const [version, account, mcpOut] = await Promise.all([
    ssh(`${CLAUDE} --version`, 20_000).catch(() => ""),
    sshPython(ACCOUNT_PY, [], 20_000).catch(() => "{}"),
    // mcp list pings every server, so it's the slow one — best-effort
    ssh(`source ~/.zshrc 2>/dev/null || true; ${CLAUDE} mcp list 2>/dev/null || true`, 45_000).catch(() => ""),
  ]);

  const acct = JSON.parse(account || "{}") as { email?: string; org?: string; model?: string };
  const mcpLines = mcpOut.split("\n").filter((l) => l.includes(" - "));
  const needAuth = mcpLines.filter((l) => /needs?\s+auth/i.test(l)).length;
  const connected = mcpLines.filter((l) => /[✔✓]/.test(l)).length;
  const failed = mcpLines.filter((l) => /[✗✘✖]|failed/i.test(l)).length;

  statusCache = {
    version: version.trim().replace(/\s*\(Claude Code\)\s*$/, "") || undefined,
    email: acct.email,
    org: acct.org,
    model: acct.model ?? "default",
    mcp: mcpLines.length > 0 ? { connected, needAuth, failed: Math.max(0, failed) } : undefined,
    ts: Date.now(),
  };
  return statusCache;
}

export function remoteTarget(): string {
  return SSH_TARGET;
}

/** Setup probes for the requirements checklist: ssh reachability + claude auth. */
export async function checkRemoteSetup(): Promise<{ ssh: boolean; auth: boolean; error?: string }> {
  try {
    await ssh("true", 8_000);
  } catch (err) {
    return { ssh: false, auth: false, error: (err as Error).message };
  }
  try {
    await checkRemoteAuth();
    return { ssh: true, auth: true };
  } catch (err) {
    return { ssh: true, auth: false, error: (err as Error).message };
  }
}

function fail(res: Response, err: unknown): void {
  const e = err as { message?: string; statusCode?: number };
  res.status(e.statusCode ?? 502).json({ error: e.message ?? String(err) });
}

export function registerRemoteRoutes(app: Express): void {
  app.get("/remote/info", (_req: Request, res: Response) => {
    res.json({ enabled: remoteEnabled(), host: REMOTE_HOST, user: REMOTE_USER });
  });
  // Without a configured host, expose only /remote/info so the UI can hide the panel.
  if (!remoteEnabled()) return;

  app.get("/remote/status", async (_req: Request, res: Response) => {
    try {
      const [status, usage] = await Promise.all([getRemoteStatus(), getRemoteUsage()]);
      res.json({ ...status, usage });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/remote/agents", async (_req: Request, res: Response) => {
    try {
      const agents = await listRemoteAgents();
      await attachContextPct(agents);
      res.json({ agents });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post("/remote/agents/start", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const unattended = body.unattended === true;
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (!NAME_RE.test(name)) {
      res.status(400).json({ error: "agent name must contain only letters, digits, dot, underscore, dash" });
      return;
    }
    // model goes into an ssh command — strict shape check (alias or full id,
    // optionally with a [1m] style suffix)
    if (model && model !== "default" && !/^[a-z0-9.-]+(\[[a-z0-9]+\])?$/i.test(model)) {
      res.status(400).json({ error: "invalid model" });
      return;
    }
    try {
      await checkRemoteAuth();
      let cmd =
        `source ~/.zshrc 2>/dev/null || true; ` +
        `${CLAUDE} --remote-control '${name}' --remote-control-session-name-prefix '${name}' ` +
        `-n '${name}' --bg '${name}'`;
      if (model && model !== "default") cmd += ` --model '${model}'`;
      if (unattended) cmd += " --dangerously-skip-permissions";
      const out = await ssh(cmd, 60_000);
      res.json({ ok: true, name, unattended, model: model || "default", output: out.trim() });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post("/remote/agents/stop", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const pid = typeof body.pid === "number" && Number.isInteger(body.pid) ? body.pid : undefined;
    const interactive = body.kind === "interactive";
    if (!NAME_RE.test(id)) {
      res.status(400).json({ error: "id must contain only letters, digits, dot, underscore, dash" });
      return;
    }
    try {
      // Interactive TUI sessions are not jobs — `claude stop` can't see them.
      // Kill the process instead (verified to be a claude process first).
      if (interactive && pid !== undefined) {
        const out = await ssh(
          `if ps -p ${pid} -o command= | grep -q claude; then kill ${pid} && echo killed; ` +
            `else echo "pid ${pid} is not a claude process (already gone?)"; fi`,
          20_000,
        );
        res.json({ ok: out.includes("killed"), id, output: out.trim() });
        return;
      }
      const out = await ssh(`${CLAUDE} stop '${id}'`, 30_000);
      res.json({ ok: true, id, output: out.trim() });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post("/remote/agents/stop-all", async (_req: Request, res: Response) => {
    try {
      const agents = await listRemoteAgents();
      const ids = agents
        .map((a) => {
          const sid = (a as Record<string, unknown>).sessionId;
          return typeof sid === "string" ? sid.split("-")[0] : "";
        })
        .filter((s) => /^[A-Za-z0-9]+$/.test(s));

      const results: Array<{ id: string; ok: boolean }> = [];
      for (const id of ids) {
        try {
          await ssh(`${CLAUDE} stop '${id}'`, 30_000);
          results.push({ id, ok: true });
        } catch {
          results.push({ id, ok: false });
        }
      }

      // pgrep sweep: background agents the registry forgot (e.g. wiped by an
      // auto-update) keep running invisibly. Only ' --bg ' processes match —
      // interactive sessions never carry that flag, so they're never touched.
      let swept: string[] = [];
      try {
        const out = await ssh(
          `sleep 1; pids=$(pgrep -u ${REMOTE_USER} -f -- ' --bg ' 2>/dev/null || true); ` +
            `for p in $pids; do kill "$p" 2>/dev/null && echo "$p"; done`,
          20_000,
        );
        swept = out.split("\n").map((s) => s.trim()).filter(Boolean);
      } catch {
        // sweep is best-effort
      }

      res.json({ ok: results.every((r) => r.ok), results, swept });
    } catch (err) {
      fail(res, err);
    }
  });

  // Archive a ghost registry entry (finished session stuck in the roster with
  // no live process). Moves ~/.claude/jobs/<id> aside — reversible, transcript
  // untouched.
  app.post("/remote/agents/clean", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!/^[A-Za-z0-9]+$/.test(id)) {
      res.status(400).json({ error: "id must be alphanumeric" });
      return;
    }
    try {
      const out = await ssh(
        `mkdir -p ~/.claude/jobs-archive && if [ -d ~/.claude/jobs/${id} ]; then ` +
          `mv ~/.claude/jobs/${id} ~/.claude/jobs-archive/${id}-$(date +%s) && echo archived; ` +
          `else echo not-found; fi`,
        20_000,
      );
      res.json({ ok: out.includes("archived"), result: out.trim() });
    } catch (err) {
      fail(res, err);
    }
  });
}
