import type { CSSProperties, ReactNode } from "react";
import type { AgentInfo, AgentDerived } from "../types";

// state -> semantic color variable
const STATE_VAR: Record<string, string> = {
  busy: "--busy",
  working: "--busy",
  running: "--busy",
  active: "--busy",
  done: "--ok",
  completed: "--ok",
  idle: "--text-3",
  failed: "--danger",
  error: "--danger",
  blocked: "--warn",
  waiting: "--warn",
};

const LIVE = new Set(["busy", "working", "running", "active"]);

// an error badge only means something if the error is fresh
const RECENT_ERROR_MS = 10 * 60_000;

function stateVar(state?: string): string {
  return STATE_VAR[(state ?? "").toLowerCase()] ?? "--text-3";
}

function ago(ts?: number): string | undefined {
  if (!ts) return undefined;
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h`;
}

export function shortModel(model?: string): string | undefined {
  return model?.replace(/^claude-/, "").replace(/\[1m\]$/, "");
}

/** `/Users/<name>/…` or `/home/<name>/…` → `~/…` */
function shortPath(p: string): string {
  return p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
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

/**
 * Context % for a session: the exact value its status line reported, else the
 * estimate derived from the transcript (sessions that render no status line).
 */
export function contextOf(
  d: AgentDerived | undefined,
): { pct: number; window?: number; title?: string } | undefined {
  if (d?.reported?.contextPct !== undefined) {
    return { pct: d.reported.contextPct, window: d.reported.contextWindow ?? d.contextWindow };
  }
  if (d?.contextPct === undefined) return undefined;
  const k = fmtWindow;
  const size =
    d.contextTokens !== undefined && d.contextWindow !== undefined
      ? `${k(d.contextTokens)} of ${k(d.contextWindow)}`
      : d.contextTokens !== undefined
        ? `${k(d.contextTokens)} of an assumed 200k`
        : "";
  return {
    pct: d.contextPct,
    window: d.contextWindow,
    title: `context window ~${d.contextPct}% used, estimated from the transcript (${size})`,
  };
}

/** 1_000_000 -> "1M", 200_000 -> "200k" */
export function fmtWindow(n: number): string {
  return n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`;
}

/**
 * `estimateTitle` marks the value as transcript-derived: shown as "~N%" with
 * that tooltip. `window` is shown after the percentage ("12% of 1M") so a
 * wrong window guess is visible at a glance.
 */
export function ContextCell({ pct, window, estimateTitle }: { pct: number; window?: number; estimateTitle?: string }) {
  const clamped = Math.max(0, Math.min(100, pct));
  // green until 40%, yellow until 50%, red above
  const tone = clamped >= 50 ? "--danger" : clamped >= 40 ? "--warn" : "--ok";
  return (
    <div className="flex h-5 items-center gap-1.5" title={estimateTitle ?? `context window ${clamped}% used`}>
      <span className="ctx-track w-14 xl:w-24" style={{ color: `var(${tone})` }}>
        <span className="ctx-fill" style={{ width: `${clamped}%`, background: `var(${tone})` }} />
      </span>
      <span className="shrink-0 text-[11px] text-[var(--text-3)]">
        {estimateTitle ? "~" : ""}
        {clamped}%{window ? ` of ${fmtWindow(window)}` : ""}
      </span>
    </div>
  );
}

function Th({ children, className = "" }: { children?: ReactNode; className?: string }) {
  return <th className={`th px-3 py-2.5 text-left ${className}`}>{children}</th>;
}

function Td({
  children,
  className = "",
  style,
}: {
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <td className={`px-3 py-2.5 align-top ${className}`} style={style}>
      {children}
    </td>
  );
}

function AgentRow({
  agent,
  child = false,
  selected,
  onSelect,
}: {
  agent: AgentInfo;
  /** subagent rendered nested under its parent session */
  child?: boolean;
  selected?: boolean;
  onSelect?: (id: string) => void;
}) {
  const d: AgentDerived | undefined = agent.derived;
  const ctx = contextOf(d);
  const live = LIVE.has((agent.state ?? "").toLowerCase());
  const started = ago(agent.startedAt);
  const model = shortModel(d?.model);
  // Activity describes what the agent is doing right now, so a session that is not
  // busy shows none. The exception is "user input": the agent is waiting on you.
  const activity = live || d?.activity === "user input" ? d?.activity : undefined;
  const detail = live ? (activity ?? d?.lastPrompt) : activity;

  return (
    <tr
      onClick={() => onSelect?.(agent.id)}
      title="Click to filter the event stream to this agent"
      className={`border-t border-[var(--line)] transition-colors ${onSelect ? "cursor-pointer" : ""}`}
      style={{ background: selected ? "var(--selected)" : undefined }}
      onMouseEnter={(e) => {
        if (!selected) e.currentTarget.style.background = "var(--row-hover)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = selected ? "var(--selected)" : "";
      }}
    >
      {/* status */}
      <Td className="whitespace-nowrap">
        <div className="flex items-center gap-2" style={{ color: `var(${stateVar(agent.state)})` }}>
          <span className={`dot ${live ? "animate-pulse" : ""}`} />
          {agent.state && (
            <span
              className="text-[10px] font-semibold uppercase tracking-wide"
              style={{ color: "var(--accent)" }}
            >
              {agent.state}
            </span>
          )}
        </div>
      </Td>

      {/* agent */}
      {/* w-full + max-w-0: the column takes the leftover width and its long
          paths truncate, instead of pushing the numeric columns off-screen */}
      <Td className={`w-full min-w-[12rem] max-w-0 overflow-hidden ${child ? "pl-7" : ""}`}>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {child && (
              <span aria-hidden className="text-[var(--text-3)]" style={{ fontFamily: "var(--font-mono)" }}>
                └
              </span>
            )}
            <span
              className={`truncate ${child ? "text-[var(--text-2)]" : "font-semibold text-[var(--text-1)]"}`}
              title={agent.cwd ?? agent.id}
            >
              {agent.label ?? agent.id}
            </span>
            {d?.isSidechain && <span className="pill pill-info">subagent</span>}
            {agent.stale && <span className="pill pill-neutral">{agent.staleReason ?? "stale"}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-3)]">
            {agent.kind && <span>{agent.kind}</span>}
            {/* narrow screens drop the model column — show it here instead */}
            {model && (
              <span className="pill pill-neutral lg:hidden" style={{ fontFamily: "var(--font-mono)" }}>
                {model}
              </span>
            )}
            {d?.permissionMode && <span className="pill pill-neutral">{d.permissionMode}</span>}
            {d?.gitBranch && <span className="pill pill-neutral">⎇ {d.gitBranch}</span>}
            {agent.waitingFor && <span className="pill pill-warn">waiting: {agent.waitingFor}</span>}
            {d && d.queued > 0 && (
              <span className="pill pill-warn" title="prompts queued behind the current turn">
                {d.queued} queued
              </span>
            )}
            {d?.lastErrorAt !== undefined && Date.now() - d.lastErrorAt < RECENT_ERROR_MS && (
              <span className="pill pill-danger" title="errors in the last 10 minutes">
                {d.errors} err
              </span>
            )}
          </div>
          {/* a subagent inherits its parent's cwd — repeating it is noise */}
          {agent.cwd && !child && (
            <span
              className="truncate text-[10px] text-[var(--text-3)]"
              style={{ fontFamily: "var(--font-mono)" }}
              title={agent.cwd}
            >
              {shortPath(agent.cwd)}
            </span>
          )}
        </div>
      </Td>

      {/* model */}
      <Td
        className="hidden whitespace-nowrap text-[var(--text-2)] lg:table-cell"
        style={{ fontFamily: "var(--font-mono)" }}
      >
        {model ?? null}
      </Td>

      {/* activity / prompt */}
      <Td className="max-w-xs">
        {detail ? (
          <div className="flex items-start gap-1.5" title={detail}>
            {activity && (
              <span
                className={`flex h-5 items-center ${live ? "animate-pulse" : ""}`}
                style={{ color: live ? "var(--busy)" : "var(--text-3)" }}
              >
                <span className="dot" style={{ width: 6, height: 6 }} />
              </span>
            )}
            <span className="line-clamp-2 text-[var(--text-2)]">{detail}</span>
          </div>
        ) : null}
      </Td>

      {/* context */}
      <Td className="whitespace-nowrap">
        {ctx ? <ContextCell pct={ctx.pct} window={ctx.window} estimateTitle={ctx.title} /> : null}
      </Td>

      {/* tokens */}
      <Td className="whitespace-nowrap text-right tabular-nums">
        {d && d.totalTokens > 0 ? (
          <span
            title={`in ${d.inputTokens} · out ${d.outputTokens} · cache-read ${d.cacheReadTokens} · ${d.turns} turns`}
            className="text-[var(--text-2)]"
            style={{ fontFamily: "var(--font-mono)" }}
          >
            {fmtTokens(d.totalTokens)}
          </span>
        ) : null}
      </Td>

      {/* cost */}
      <Td
        className="whitespace-nowrap text-right tabular-nums text-[var(--text-2)]"
        style={{ fontFamily: "var(--font-mono)" }}
      >
        {d?.reported?.costUsd !== undefined ? (
          <span title="exact, as reported by Claude Code">${d.reported.costUsd.toFixed(2)}</span>
        ) : d && d.costUsd > 0 ? (
          fmtCost(d.costUsd, d.costPartial)
        ) : null}
      </Td>

      {/* age */}
      <Td
        className="whitespace-nowrap text-right tabular-nums text-[var(--text-3)]"
        style={{ fontFamily: "var(--font-mono)" }}
      >
        <span title={agent.pid ? `pid ${agent.pid}` : undefined}>{started ?? ""}</span>
      </Td>
    </tr>
  );
}

/**
 * Order rows so each subagent sits right under its parent session. Subagents
 * whose parent isn't in this table (e.g. the parent aged into the inactive
 * list) still show, appended at the end as their own rows.
 */
function orderRows(agents: AgentInfo[]): { agent: AgentInfo; child: boolean }[] {
  const children = new Map<string, AgentInfo[]>();
  for (const a of agents) {
    if (!a.parentId) continue;
    const list = children.get(a.parentId) ?? [];
    list.push(a);
    children.set(a.parentId, list);
  }
  const rows: { agent: AgentInfo; child: boolean }[] = [];
  for (const a of agents) {
    if (a.parentId) continue;
    rows.push({ agent: a, child: false });
    for (const c of children.get(a.id) ?? []) rows.push({ agent: c, child: true });
    children.delete(a.id);
  }
  // child:false — there is no parent row above to nest under, and child
  // styling would hide the cwd and point the └ glyph at an unrelated row
  for (const orphans of children.values()) {
    for (const c of orphans) rows.push({ agent: c, child: false });
  }
  return rows;
}

export function AgentTable({
  agents,
  selectedId,
  onSelect,
}: {
  agents: AgentInfo[];
  selectedId?: string;
  onSelect?: (id: string) => void;
}) {
  return (
    <div className="panel overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr style={{ background: "var(--surface-2)" }}>
            <Th>Status</Th>
            <Th>Agent</Th>
            <Th className="hidden lg:table-cell">Model</Th>
            <Th>Activity</Th>
            <Th>Context</Th>
            <Th className="text-right">Tokens</Th>
            <Th className="text-right">Cost</Th>
            <Th className="text-right">Age</Th>
          </tr>
        </thead>
        <tbody>
          {orderRows(agents).map(({ agent, child }) => (
            <AgentRow
              key={agent.id}
              agent={agent}
              child={child}
              selected={agent.id === selectedId}
              onSelect={onSelect}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
