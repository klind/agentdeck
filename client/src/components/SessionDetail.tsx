import { useEffect, useState } from "react";
import type { AgentInfo } from "../types";
import { shortModel } from "./AgentTable";

const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:4000";

interface DetailEvent {
  ts?: string;
  type: "prompt" | "assistant" | "tool" | "error";
  text: string;
}

interface Detail {
  events: DetailEvent[];
  derived?: {
    model?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
    costUsd: number;
    costPartial: boolean;
    turns: number;
  };
}

const TYPE_STYLE: Record<DetailEvent["type"], { label: string; color: string }> = {
  prompt: { label: "you", color: "--accent" },
  assistant: { label: "agent", color: "--ok" },
  tool: { label: "tool", color: "--info" },
  error: { label: "error", color: "--danger" },
};

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

function time(ts?: string): string {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString(undefined, { hour12: false });
}

export function SessionDetail({
  agent,
  onClose,
}: {
  agent: AgentInfo;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<Detail | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    setDetail(undefined);
    setError(undefined);
    fetch(`${API}/sessions/${agent.id}/detail`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        setDetail(body as Detail);
      })
      .catch((e) => setError((e as Error).message));
  }, [agent.id]);

  const d = detail?.derived;

  return (
    <section className="mt-6">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="th">
          Session detail
          <span className="ml-2 font-normal normal-case tracking-normal text-[var(--text-3)]">
            {agent.label ?? agent.id}
          </span>
        </h2>
        <button onClick={onClose} className="btn btn-outline">
          close
        </button>
      </div>

      <div className="panel">
        {/* stats strip */}
        {d && (
          <div
            className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-[var(--line)] px-4 py-2 text-[11px] text-[var(--text-2)]"
            style={{ fontFamily: "var(--font-mono)" }}
          >
            {d.model && <span>{shortModel(d.model)}</span>}
            <span>{d.turns} turns</span>
            <span title="input / output / cache-read / cache-write">
              in {fmtTokens(d.inputTokens)} · out {fmtTokens(d.outputTokens)} · cr{" "}
              {fmtTokens(d.cacheReadTokens)} · cw {fmtTokens(d.cacheCreationTokens)}
            </span>
            <span>
              {d.costPartial ? "≥" : "~"}${d.costUsd.toFixed(2)}
            </span>
          </div>
        )}

        {/* events */}
        {error ? (
          <p className="px-4 py-3 text-xs text-[var(--danger)]">{error}</p>
        ) : !detail ? (
          <p className="px-4 py-3 text-xs text-[var(--text-3)]">loading…</p>
        ) : detail.events.length === 0 ? (
          <p className="px-4 py-3 text-xs text-[var(--text-3)]">no events in this session yet</p>
        ) : (
          <div className="max-h-96 overflow-auto">
            {detail.events.map((e, i) => {
              const style = TYPE_STYLE[e.type];
              return (
                <div
                  key={i}
                  className="flex items-baseline gap-3 border-b border-[var(--line)] px-4 py-2 text-xs last:border-b-0"
                >
                  <span
                    className="w-14 shrink-0 text-[var(--text-3)]"
                    style={{ fontFamily: "var(--font-mono)" }}
                  >
                    {time(e.ts)}
                  </span>
                  <span
                    className="w-12 shrink-0 font-semibold"
                    style={{ color: `var(${style.color})`, fontFamily: "var(--font-mono)" }}
                  >
                    {style.label}
                  </span>
                  <span className="whitespace-pre-wrap break-words text-[var(--text-2)]">
                    {e.text}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
