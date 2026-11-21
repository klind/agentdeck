import { spawn } from "node:child_process";
import path from "node:path";
import { bus } from "../bus.js";
import { hydrateSession, listTranscriptSessions, subagentMetaFor } from "./jsonl.js";
import { getDerived } from "../sessionStore.js";
import type { AgentInfo } from "../types.js";

const INTERVAL = Number(process.env.POLL_INTERVAL_MS ?? 2000);
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

// Transcript-age thresholds for the roster. A transcript written within LIVE is
// shown as actively working, within ACTIVE as a live-but-idle session, and
// anything older than INCLUDE is left out entirely.
const LIVE_MS = Number(process.env.ROSTER_LIVE_MS ?? 2 * 60_000);
const ACTIVE_MS = Number(process.env.ROSTER_ACTIVE_MS ?? 10 * 60_000);
const INCLUDE_MS = Number(process.env.ROSTER_INCLUDE_MS ?? 24 * 60 * 60_000);

/**
 * Feed 2 — build the agent roster.
 *
 * Transcript files are the SOURCE OF TRUTH: every session — interactive or
 * background, launched by the CLI or the desktop app — writes one, and they
 * survive the registry resets `claude agents --json` suffers (its roster is an
 * in-memory registry per install; an auto-update wipes it and already-running
 * sessions never re-register). The registry is polled purely as ENRICHMENT:
 * when it knows a session it contributes live state, pid and kind, but its
 * absence can no longer blank the dashboard.
 */
export function startPoller(): () => void {
  let stopped = false;

  const tick = (): void => {
    if (stopped) return;
    runClaudeAgentsJson()
      .catch((err: unknown) => {
        bus.publish({
          source: "poller",
          type: "error",
          ts: Date.now(),
          payload: String(err instanceof Error ? err.message : err),
        });
        return [] as AgentInfo[]; // registry unavailable — roster still works from transcripts
      })
      .then((registry) => {
        bus.publishSnapshot({ agents: buildRoster(registry), ts: Date.now() });
      })
      .finally(() => {
        if (!stopped) setTimeout(tick, INTERVAL);
      });
  };

  tick();
  return () => {
    stopped = true;
  };
}

/**
 * Last process id the registry reported per session. When a session drops out
 * of the registry, its process tells whether it ended (gone) or the registry
 * was only wiped by an auto-update (still running).
 */
const lastPidBySession = new Map<string, number>();

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function buildRoster(registry: AgentInfo[]): AgentInfo[] {
  const now = Date.now();
  const byId = new Map<string, AgentInfo>();

  // 1) Seed from transcripts: recent activity ⇒ a session, registry or not.
  //    Subagents are ephemeral — show them while they're working (and briefly
  //    after), but don't let finished ones pile up in the inactive list.
  const transcripts = listTranscriptSessions();

  // A session whose subagent is still writing is not idle: while the Task tool
  // runs, the parent transcript gets no appends, so judging the parent by its
  // own mtime alone would mark it stale and split it from its busy child.
  // Fold each child's last write into the parent's age.
  const lastChildWrite = new Map<string, number>();
  for (const t of transcripts) {
    if (!t.parentId) continue;
    const prev = lastChildWrite.get(t.parentId) ?? 0;
    if (t.mtimeMs > prev) lastChildWrite.set(t.parentId, t.mtimeMs);
  }

  const inRegistry = new Set(registry.map((r) => r.id));
  for (const r of registry) if (r.pid) lastPidBySession.set(r.id, r.pid);

  for (const t of transcripts) {
    const ownAge = now - t.mtimeMs;
    const age = t.parentId ? ownAge : Math.min(ownAge, now - (lastChildWrite.get(t.id) ?? 0));
    if (age > (t.parentId ? ACTIVE_MS : INCLUDE_MS)) continue;
    // a session that left the registry and whose process is gone has ended,
    // even though its transcript was written moments ago (the shutdown line)
    const lastPid = t.parentId || inRegistry.has(t.id) ? undefined : lastPidBySession.get(t.id);
    const ended = lastPid !== undefined && !processAlive(lastPid);
    const active = age <= ACTIVE_MS && !ended;
    const info: AgentInfo = {
      id: t.id,
      parentId: t.parentId,
      startedAt: t.birthtimeMs,
      state: !active ? undefined : age <= LIVE_MS ? "busy" : "idle",
      stale: !active,
      staleReason: active ? undefined : ended ? "process exited" : `inactive ${fmtAge(age)}`,
    };
    if (t.parentId) {
      const meta = subagentMetaFor(t.file);
      info.label = meta?.description;
      // no fallback: the isSidechain pill already says "subagent", and a
      // literal "subagent" kind would render the word twice on the same row
      info.kind = meta?.agentType;
    }
    byId.set(t.id, info);
  }

  // 2) Overlay the live registry where it has an opinion (it tracks real
  //    process state, which beats mtime heuristics) and keep any registry-only
  //    sessions (e.g. just dispatched, transcript not seen yet).
  for (const r of registry) {
    classifyStale(r);
    const t = byId.get(r.id);
    if (!t) {
      byId.set(r.id, r);
      continue;
    }
    t.state = r.state ?? t.state;
    t.label = r.label ?? t.label;
    t.cwd = r.cwd ?? t.cwd;
    t.summary = r.summary;
    t.kind = r.kind;
    t.pid = r.pid;
    t.startedAt = r.startedAt ?? t.startedAt;
    t.waitingFor = r.waitingFor;
    t.stale = r.stale ?? false;
    t.staleReason = r.staleReason;
    t.raw = r.raw;
  }

  // 3) Merge transcript-derived stats onto every row (sessionId === id).
  const agents = [...byId.values()];
  for (const a of agents) {
    hydrateSession(a.id);
    const d = getDerived(a.id);
    if (d) {
      a.derived = d;
      if (d.title) a.label = d.title; // prefer the real session title
      a.cwd ??= d.cwd;
    }
    if (!a.label && a.cwd) a.label = path.basename(a.cwd);
  }

  // Active sessions first, newest first within each group.
  agents.sort(
    (x, y) => Number(x.stale ?? false) - Number(y.stale ?? false) || (y.startedAt ?? 0) - (x.startedAt ?? 0),
  );
  return agents;
}

function fmtAge(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function runClaudeAgentsJson(): Promise<AgentInfo[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, ["agents", "--json"], { shell: false });
    let out = "";
    let err = "";

    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `${CLAUDE_BIN} exited with code ${code}`));
        return;
      }
      try {
        resolve(normalize(JSON.parse(out)));
      } catch (e) {
        reject(new Error(`Failed to parse \`${CLAUDE_BIN} agents --json\`: ${String(e)}`));
      }
    });
  });
}

/**
 * Defensive normalizer. We don't have a documented schema, so we accept an
 * array at the top level, or wrapped under `agents`/`sessions`, and probe a
 * range of plausible field names. The original object is kept under `raw`.
 */
function normalize(data: unknown): AgentInfo[] {
  const arr: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.agents)
      ? data.agents
      : isRecord(data) && Array.isArray(data.sessions)
        ? data.sessions
        : [];

  return arr.map((item, i) => {
    const a = isRecord(item) ? item : {};
    const cwd = str(a, ["cwd", "directory", "workingDirectory", "projectPath"]);
    return {
      // Prefer the FULL sessionId (background sessions also carry a short `id`,
      // but transcripts are named with the full uuid — we need it to correlate).
      id: str(a, ["sessionId", "session_id", "id", "uuid"]) ?? String(i),
      // Real `claude agents --json` has no friendly name, so fall back to the
      // working-directory basename, which reads well as a card title.
      label: str(a, ["label", "name", "title", "summary"]) ?? (cwd ? path.basename(cwd) : undefined),
      // `status` (e.g. "busy") is the documented-in-practice field; "state" kept
      // as a fallback for other/older shapes.
      state: str(a, ["status", "state"]),
      cwd,
      summary: str(a, ["summary", "lastMessage", "detail", "description"]),
      tokens: num(a, ["tokens", "tokenCount"]) ?? nestedTokens(a),
      kind: str(a, ["kind", "type"]),
      pid: num(a, ["pid"]),
      startedAt: num(a, ["startedAt", "started_at"]),
      waitingFor: str(a, ["waitingFor"]),
      raw: a,
    } satisfies AgentInfo;
  });
}

/**
 * `claude agents --json` never prunes its roster: finished background sessions
 * stay listed as state "done" (their `pid` points at a recycled `--bg-spare`
 * daemon process, so pid liveness alone is not enough), and orphaned blocked
 * sessions linger with no pid at all. Flag those so the UI can demote them.
 */
function classifyStale(a: AgentInfo): void {
  const raw = isRecord(a.raw) ? a.raw : {};
  if (raw.state === "done") {
    a.stale = true;
    a.staleReason = "finished";
  } else if (a.pid === undefined) {
    a.stale = true;
    a.staleReason = "no process";
  } else if (!isPidAlive(a.pid)) {
    a.stale = true;
    a.staleReason = "process exited";
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return isRecord(err) && err.code === "EPERM";
  }
}

function nestedTokens(a: Record<string, unknown>): number | undefined {
  const usage = a.usage;
  if (isRecord(usage)) return num(usage, ["tokens", "total", "totalTokens"]);
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function num(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}
