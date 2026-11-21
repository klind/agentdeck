import type { ReactNode } from "react";
import type { AgentInfo, AgentDerived } from "../types";
import { contextOf } from "./AgentTable";

const STATE_COLOR: Record<string, string> = {
  busy: "bg-blue-500",
  working: "bg-blue-500",
  running: "bg-blue-500",
  active: "bg-blue-500",
  done: "bg-green-500",
  completed: "bg-green-500",
  idle: "bg-zinc-500",
  failed: "bg-red-500",
  error: "bg-red-500",
  blocked: "bg-yellow-500",
  waiting: "bg-yellow-500",
};

const LIVE = new Set(["busy", "working", "running", "active"]);

function stateColor(state?: string): string {
  return STATE_COLOR[(state ?? "").toLowerCase()] ?? "bg-zinc-500";
}

function ago(ts?: number): string | undefined {
  if (!ts) return undefined;
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function shortModel(model?: string): string | undefined {
  return model?.replace(/^claude-/, "").replace(/\[1m\]$/, "");
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

function fmtCost(usd: number, partial: boolean): string {
  const v = usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2);
  return `${partial ? "≥" : "~"}$${v}`;
}

function ContextBar({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const fill = clamped >= 85 ? "bg-red-400" : clamped >= 60 ? "bg-amber-400" : "bg-sky-400";
  return (
    <div
      className="mt-1 flex items-center gap-2 text-[11px] text-zinc-500"
      title={`context window ${clamped}% used`}
    >
      <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
        <span className={`block h-full rounded-full ${fill}`} style={{ width: `${clamped}%` }} />
      </span>
      <span className="shrink-0">{clamped}% ctx</span>
    </div>
  );
}

function Pill({ children, tone = "zinc" }: { children: ReactNode; tone?: "zinc" | "red" | "amber" | "violet" }) {
  const tones = {
    zinc: "bg-zinc-800 text-zinc-300",
    red: "bg-red-950/60 text-red-300",
    amber: "bg-amber-950/60 text-amber-300",
    violet: "bg-violet-950/60 text-violet-300",
  };
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${tones[tone]}`}>{children}</span>;
}

export function AgentCard({ agent }: { agent: AgentInfo }) {
  const d: AgentDerived | undefined = agent.derived;
  const ctx = contextOf(d);
  const dot = stateColor(agent.state);
  const live = LIVE.has((agent.state ?? "").toLowerCase());
  const started = ago(agent.startedAt);
  const model = shortModel(d?.model);

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 shadow-sm transition-colors hover:border-zinc-700">
      {/* title row */}
      <div className="flex items-center gap-2">
        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dot} ${live ? "animate-pulse" : ""}`} />
        <h3 className="min-w-0 flex-1 truncate font-semibold text-zinc-100" title={agent.cwd ?? agent.id}>
          {agent.label ?? agent.id}
        </h3>
        {model && <Pill tone="violet">{model}</Pill>}
      </div>

      {/* status row */}
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-500">
        {agent.state && <span className="font-medium uppercase tracking-wide text-zinc-400">{agent.state}</span>}
        {agent.stale && <Pill>{agent.staleReason ?? "stale"}</Pill>}
        {agent.kind && <span>{agent.kind}</span>}
        {d?.permissionMode && <Pill>{d.permissionMode}</Pill>}
        {d?.gitBranch && <Pill>⎇ {d.gitBranch}</Pill>}
        {d?.isSidechain && <Pill tone="violet">subagent</Pill>}
        {agent.waitingFor && <Pill tone="amber">waiting: {agent.waitingFor}</Pill>}
      </div>

      {/* what it's working on */}
      {d?.lastPrompt && (
        <p className="line-clamp-2 text-sm text-zinc-300" title={d.lastPrompt}>
          {d.lastPrompt}
        </p>
      )}

      {/* live activity */}
      {d?.activity && (
        <div className="flex items-center gap-1.5 text-xs text-zinc-400">
          <span className={`h-1.5 w-1.5 rounded-full ${live ? "animate-pulse bg-blue-400" : "bg-zinc-600"}`} />
          {d.activity}
        </div>
      )}

      {/* cwd */}
      {agent.cwd && (
        <p className="truncate font-mono text-[10px] text-zinc-600" title={agent.cwd}>
          {agent.cwd}
        </p>
      )}

      {/* context window usage */}
      {ctx && <ContextBar pct={ctx.pct} />}

      {/* metrics + health */}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-zinc-800/70 pt-2 text-[11px] text-zinc-500">
        {d && d.totalTokens > 0 && (
          <span title={`in ${d.inputTokens} · out ${d.outputTokens} · cache-read ${d.cacheReadTokens}`}>
            <span className="text-zinc-300">{fmtTokens(d.totalTokens)}</span> tok
          </span>
        )}
        {d?.reported?.costUsd !== undefined ? (
          <span className="text-zinc-300" title="exact, as reported by Claude Code">
            ${d.reported.costUsd.toFixed(2)}
          </span>
        ) : (
          d && d.costUsd > 0 && <span className="text-zinc-300">{fmtCost(d.costUsd, d.costPartial)}</span>
        )}
        {d?.reported?.linesAdded !== undefined && (
          <span>
            <span className="text-green-500">+{d.reported.linesAdded}</span>/
            <span className="text-red-400">-{d.reported.linesRemoved ?? 0}</span>
          </span>
        )}
        {d && d.turns > 0 && <span>{d.turns} turns</span>}
        {d && d.queued > 0 && <Pill tone="amber">{d.queued} queued</Pill>}
        {d && d.errors > 0 && <Pill tone="red">{d.errors} err</Pill>}

        <span className="ml-auto text-zinc-600">
          {started ?? ""}
          {agent.pid ? `${started ? " · " : ""}pid ${agent.pid}` : ""}
        </span>
      </div>
    </div>
  );
}
