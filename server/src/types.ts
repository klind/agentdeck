// Normalized envelope shared by every feed. Because the exact shapes coming out
// of Claude Code (hook payloads, `claude agents --json`, transcript JSONL, OTLP)
// are not all officially documented, feeds map their raw input into these loose
// types and always keep the original under `raw`/`payload` for inspection.

export type FeedSource = "hook" | "poller" | "jsonl" | "otel";

export interface AgentEvent {
  source: FeedSource;
  /** e.g. "SubagentStart", "PreToolUse", "snapshot", "metrics", "error" */
  type: string;
  agentId?: string;
  label?: string;
  /** epoch millis */
  ts: number;
  payload?: unknown;
}

export interface AgentInfo {
  id: string;
  /** owning session id — set only for subagent sidechains, nests them in the UI */
  parentId?: string;
  label?: string;
  state?: string;
  cwd?: string;
  summary?: string;
  tokens?: number;
  /** e.g. "interactive" — from `claude agents --json` */
  kind?: string;
  pid?: number;
  /** epoch millis the session started */
  startedAt?: number;
  /** for blocked/waiting background sessions, e.g. "dialog open" */
  waitingFor?: string;
  /**
   * true when the session is no longer really running: `claude agents --json`
   * keeps finished/orphaned background sessions in its roster, so the poller
   * verifies liveness (state + pid) and flags the leftovers.
   */
  stale?: boolean;
  /** why it was flagged, e.g. "finished" | "no process" | "process exited" */
  staleReason?: string;
  /** derived from the session transcript, correlated by sessionId === id */
  derived?: AgentDerived;
  /** the original, un-normalized object from `claude agents --json` */
  raw?: unknown;
}

/**
 * Per-session state aggregated from the transcript JSONL (feed 3), merged onto
 * the matching agent card by sessionId.
 */
export interface AgentDerived {
  title?: string; // aiTitle
  lastPrompt?: string;
  model?: string;
  cwd?: string;
  gitBranch?: string;
  permissionMode?: string;
  version?: string;
  // usage (cumulative across assistant turns)
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number;
  /** true if any turn used a model with no known price (cost is a lower bound) */
  costPartial: boolean;
  turns: number;
  // context window, estimated from the last assistant message's usage — the
  // fallback for sessions with no statusline (reported.contextPct is exact)
  contextTokens?: number;
  /** window the estimate assumes: 200k, or 1M once the transcript shows it */
  contextWindow?: number;
  contextPct?: number;
  // live-ish
  activity?: string; // "running Bash" | "writing" | "thinking" | "user input"
  queued: number;
  // health
  errors: number;
  lastErrorAt?: number;
  isSidechain: boolean;
  /** exact numbers reported by Claude Code's statusline payload (preferred over computed) */
  reported?: ReportedStatus;
}

/**
 * Snapshot of Claude Code's own session stats, forwarded by the statusline
 * wrapper script (scripts/statusline.sh -> POST /statusline). These are the
 * exact numbers the terminal status line shows, so the UI prefers them over
 * the transcript-derived approximations.
 */
export interface ReportedStatus {
  costUsd?: number;
  linesAdded?: number;
  linesRemoved?: number;
  contextPct?: number;
  /** window size the status line reports alongside contextPct */
  contextWindow?: number;
  modelDisplay?: string;
  ts: number;
}

export interface AgentSnapshot {
  agents: AgentInfo[];
  ts: number;
}

export type WsMessage =
  | { kind: "event"; data: AgentEvent }
  | { kind: "snapshot"; data: AgentSnapshot };
