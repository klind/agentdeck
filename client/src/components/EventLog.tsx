import { useMemo, useState } from "react";
import type { AgentEvent, AgentInfo, FeedSource } from "../types";

// stable per-agent hue so each session's lines are visually grouped
const AGENT_HUES = [185, 145, 25, 45, 5, 205, 90, 330];

function hashIndex(id: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % mod;
}

// color the type token by what it is
function typeVar(type: string): string {
  switch (type) {
    case "assistant":
      return "--ok";
    case "user":
      return "--info";
    case "ai-title":
    case "last-prompt":
      return "--accent";
    case "queue-operation":
      return "--warn";
    case "api_error":
    case "error":
      return "--danger";
    default:
      return "--text-2";
  }
}

const SOURCES: FeedSource[] = ["jsonl", "hook", "poller", "otel"];

// High-volume, low-signal event types hidden by default. Toggle "noise" to see them.
const NOISE_TYPES = new Set([
  "user", // almost always tool_result echoes
  "system",
  "file-history-snapshot",
  "PreToolUse",
  "PostToolUse",
]);

function time(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

export function EventLog({
  events,
  agents,
  selectedAgentId,
  onClearSelection,
}: {
  events: AgentEvent[];
  agents: AgentInfo[];
  selectedAgentId?: string;
  onClearSelection?: () => void;
}) {
  const [hidden, setHidden] = useState<Set<FeedSource>>(new Set());
  const [showNoise, setShowNoise] = useState(false);

  // agentId -> short display name
  const nameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of agents) m.set(a.id, a.label ?? a.id.slice(0, 8));
    return m;
  }, [agents]);

  const shown = events.filter(
    (e) =>
      !hidden.has(e.source) &&
      (showNoise || !NOISE_TYPES.has(e.type)) &&
      (!selectedAgentId || e.agentId === selectedAgentId),
  );

  const selectedName = selectedAgentId
    ? nameById.get(selectedAgentId) ?? selectedAgentId.slice(0, 8)
    : undefined;

  function toggle(src: FeedSource) {
    setHidden((prev) => {
      const next = new Set(prev);
      next.has(src) ? next.delete(src) : next.add(src);
      return next;
    });
  }

  return (
    <div className="flex h-full flex-col">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="th shrink-0">Event stream</h2>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <button
            onClick={() => setShowNoise((v) => !v)}
            title="Show high-volume events (tool results, file snapshots, pre/post tool-use)"
            className={`pill ${showNoise ? "pill-neutral" : "pill-neutral line-through opacity-50"}`}
          >
            noise
          </button>
          <span className="mx-0.5 h-3 w-px bg-[var(--line-strong)]" />
          {SOURCES.map((s) => (
            <button
              key={s}
              onClick={() => toggle(s)}
              className={`pill ${hidden.has(s) ? "pill-neutral line-through opacity-50" : "pill-neutral"}`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {selectedName && (
        <button
          onClick={onClearSelection}
          className="pill pill-accent mb-2 cursor-pointer self-start"
          title="Click to clear filter"
        >
          filtered: {selectedName}
          <span className="opacity-60">✕</span>
        </button>
      )}

      <div
        className="panel flex-1 overflow-auto text-xs"
        style={{ fontFamily: "var(--font-mono)", background: "var(--surface)" }}
      >
        {shown.length === 0 ? (
          <p className="p-3 text-[var(--text-3)]">
            {selectedName ? `No events for ${selectedName} yet…` : "Waiting for events…"}
          </p>
        ) : (
          shown.map((e, i) => {
            const name = e.agentId ? nameById.get(e.agentId) ?? e.agentId.slice(0, 8) : undefined;
            const hue = e.agentId ? AGENT_HUES[hashIndex(e.agentId, AGENT_HUES.length)] : 0;
            return (
              <div
                key={`${e.ts}-${i}`}
                className="flex items-baseline gap-2 border-b border-[var(--line)] px-3 py-1.5 last:border-b-0"
              >
                <span className="shrink-0 text-[var(--text-3)]">{time(e.ts)}</span>
                {name && (
                  <span className="flex max-w-[110px] shrink-0 items-center gap-1" title={name}>
                    <span
                      className="dot"
                      style={{ width: 6, height: 6, color: `oklch(0.72 0.16 ${hue})` }}
                    />
                    <span className="truncate text-[var(--text-3)]">{name}</span>
                  </span>
                )}
                <span className="shrink-0" style={{ color: `var(${typeVar(e.type)})` }}>
                  {e.type}
                </span>
                {e.label && <span className="truncate text-[var(--text-2)]">{e.label}</span>}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
