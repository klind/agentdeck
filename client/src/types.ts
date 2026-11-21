// Mirror of server/src/types.ts (kept in sync by hand for now).

export type FeedSource = "hook" | "poller" | "jsonl" | "otel";

export interface AgentEvent {
  source: FeedSource;
  type: string;
  agentId?: string;
  label?: string;
  ts: number;
  payload?: unknown;
}

export interface AgentInfo {
  id: string;
  parentId?: string;
  label?: string;
  state?: string;
  cwd?: string;
  summary?: string;
  tokens?: number;
  kind?: string;
  pid?: number;
  startedAt?: number;
  waitingFor?: string;
  stale?: boolean;
  staleReason?: string;
  derived?: AgentDerived;
  raw?: unknown;
}

export interface AgentDerived {
  title?: string;
  lastPrompt?: string;
  model?: string;
  cwd?: string;
  gitBranch?: string;
  permissionMode?: string;
  version?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number;
  costPartial: boolean;
  turns: number;
  contextTokens?: number;
  contextWindow?: number;
  contextPct?: number;
  activity?: string;
  queued: number;
  errors: number;
  lastErrorAt?: number;
  isSidechain: boolean;
  reported?: ReportedStatus;
}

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
