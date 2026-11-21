import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ContextCell, fmtWindow, shortModel } from "./AgentTable";

const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:4000";

interface RemoteAgent {
  sessionId?: string;
  name?: string;
  kind?: string;
  /** field name varies by remote CLI version */
  status?: string;
  state?: string;
  startedAt?: number;
  /** derived server-side from the session transcript on the remote host */
  contextPct?: number;
  /** window the percentage is of, and which evidence picked it */
  contextWindow?: number;
  contextWindowSource?: string;
  contextTokens?: number;
  /** background job's live one-line status (~/.claude/jobs/<id>/state.json), and when it last changed */
  detail?: string;
  detailAt?: string;
  /** the task brief the job was started with */
  intent?: string;
  /** AI-generated transcript title, for sessions with no registry name */
  title?: string;
  /** derived from the session transcript on the remote host */
  model?: string;
  pid?: number;
  /** Task-tool subagents of this session still writing their transcript */
  subagents?: RemoteSubagent[];
}

interface RemoteSubagent {
  id: string;
  agentType?: string;
  description?: string;
  model?: string;
  startedAt?: number;
  lastWriteAt?: number;
  /** "working" when written in the last 2 min, else "idle" */
  status: string;
  contextPct?: number;
  contextWindow?: number;
  contextWindowSource?: string;
  contextTokens?: number;
}

interface QuotaWindow {
  pct: number;
  resetsAt?: string;
}

interface RemoteStatus {
  version?: string;
  email?: string;
  org?: string;
  model?: string;
  mcp?: { connected: number; needAuth: number; failed: number };
  usage?: {
    session?: QuotaWindow;
    week?: QuotaWindow;
    weekSonnet?: QuotaWindow;
    weekOpus?: QuotaWindow;
  };
}

function fmtReset(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function QuotaBar({ label, win }: { label: string; win: QuotaWindow }) {
  const clamped = Math.max(0, Math.min(100, Math.round(win.pct)));
  const tone = clamped >= 85 ? "--danger" : clamped >= 60 ? "--warn" : "--ok";
  const reset = fmtReset(win.resetsAt);
  return (
    <>
      <dt className="whitespace-nowrap text-[var(--text-3)]">{label}</dt>
      <dd className="flex items-center gap-1.5 whitespace-nowrap">
        <span className="ctx-track w-20 shrink-0">
          <span className="ctx-fill" style={{ width: `${clamped}%`, background: `var(${tone})` }} />
        </span>
        <span className="w-8 text-right tabular-nums text-[var(--text-2)]">{clamped}%</span>
        {reset && <span className="text-[var(--text-3)]">resets {reset}</span>}
      </dd>
    </>
  );
}

const STATUS_VAR: Record<string, string> = {
  idle: "--accent",
  blocked: "--warn",
  waiting: "--warn",
  running: "--ok",
  working: "--ok",
  busy: "--ok",
  stopped: "--text-3",
  done: "--text-3",
  completed: "--text-3",
  "awaiting input": "--warn",
  errored: "--danger",
};

// the Studio TUI's names for a job's state
const STATE_LABEL: Record<string, string> = {
  done: "completed",
  blocked: "awaiting input",
};

/**
 * Prefer the job's own `state` (working / blocked / done), which the Studio
 * TUI groups by, over the process `status` (busy / idle): a finished job's
 * process is just "idle". But `state` is only updated by the job itself, so
 * "working" goes stale once a turn ends without the job marking itself
 * blocked or done; an idle process then means it is waiting, not working.
 */
function statusOf(a: RemoteAgent): string {
  if (a.state === "working" && a.status === "idle") return "idle";
  const s = a.state ?? a.status ?? "?";
  return STATE_LABEL[s] ?? s;
}

function shortId(a: RemoteAgent): string {
  return a.sessionId?.split("-")[0] ?? "?";
}

/** ISO time -> "42s" / "7m" / "3h" since then */
function agoShort(iso: string): string {
  const secs = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(secs)) return "";
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 3600)}h`;
}

function startedAt(ms?: number): string {
  if (!ms) return "?";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A subagent nested under its session's row — read-only (it ends with its parent's turn). */
function SubagentRow({ sub }: { sub: RemoteSubagent }) {
  return (
    <tr className="border-t border-[var(--line)]">
      <td className="w-full min-w-[12rem] max-w-0 py-2 pl-7 pr-4 text-[var(--text-2)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className="text-[var(--text-3)]" style={{ fontFamily: "var(--font-mono)" }}>
            └
          </span>
          <span className="truncate" title={sub.description}>
            {sub.description ?? sub.id}
          </span>
        </div>
        <div className="truncate pl-4 text-[11px] text-[var(--text-3)]">
          {[sub.agentType, sub.lastWriteAt && `last write · ${agoShort(new Date(sub.lastWriteAt).toISOString())}`]
            .filter(Boolean)
            .join(" · ")}
        </div>
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-[var(--text-2)]">
        <span className="pill pill-info">subagent</span>
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-[var(--text-2)]" style={{ fontFamily: "var(--font-mono)" }}>
        {shortModel(sub.model) ?? ""}
      </td>
      <td className="whitespace-nowrap px-3 py-2" style={{ color: `var(${STATUS_VAR[sub.status] ?? "--text-2"})` }}>
        {sub.status}
      </td>
      <td className="whitespace-nowrap px-3 py-2">
        {sub.contextPct !== undefined ? (
          <ContextCell
            pct={sub.contextPct}
            window={sub.contextWindow}
            estimateTitle={
              sub.contextWindow
                ? `context window ~${sub.contextPct}% used, estimated from the transcript (${fmtWindow(sub.contextTokens ?? 0)} of ${fmtWindow(sub.contextWindow)}; window from ${sub.contextWindowSource ?? "default"})`
                : undefined
            }
          />
        ) : null}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-[var(--text-3)]">{startedAt(sub.startedAt)}</td>
      <td className="px-3 py-2 text-[11px] text-[var(--text-3)]" style={{ fontFamily: "var(--font-mono)" }}>
        {sub.id.replace(/^agent-/, "").slice(0, 8)}
      </td>
      <td className="px-3 py-2" />
    </tr>
  );
}

async function api(pathname: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${API}${pathname}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export function RemoteAgents() {
  const [host, setHost] = useState<string>("");
  const [status, setStatus] = useState<RemoteStatus | undefined>(undefined);
  const [showInfo, setShowInfo] = useState(false);
  const infoRef = useRef<HTMLSpanElement | null>(null);

  // close the info popover on any click outside it (or Escape)
  useEffect(() => {
    if (!showInfo) return;
    const onPointerDown = (e: MouseEvent) => {
      if (infoRef.current && !infoRef.current.contains(e.target as Node)) setShowInfo(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowInfo(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showInfo]);
  const [agents, setAgents] = useState<RemoteAgent[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | undefined>(undefined); // action in flight
  const [name, setName] = useState("");
  const [model, setModel] = useState("default");
  const [unattended, setUnattended] = useState(false);
  const [armStopAll, setArmStopAll] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const data = await api("/remote/agents");
      setAgents(data.agents as RemoteAgent[]);
    } catch (e) {
      setError((e as Error).message);
      setAgents(undefined);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    api("/remote/info")
      .then((d) => setHost(`${d.user}@${d.host}`))
      .catch(() => {});
    api("/remote/status")
      .then((d) => setStatus(d as RemoteStatus))
      .catch(() => {});
    void refresh();
  }, [refresh]);

  // keep the list honest without manual refreshes — poll while the tab is visible
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 20_000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function run(label: string, fn: () => Promise<string>) {
    setBusy(label);
    setError(undefined);
    setNotice(undefined);
    try {
      setNotice(await fn());
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
      setArmStopAll(false);
    }
  }

  const start = () =>
    run("start", async () => {
      const trimmed = name.trim();
      await api("/remote/agents/start", {
        method: "POST",
        body: JSON.stringify({ name: trimmed, unattended, model }),
      });
      setName("");
      return `started ${unattended ? "UNATTENDED " : ""}agent “${trimmed}”${
        model !== "default" ? ` on ${model}` : ""
      }`;
    });

  const stopOne = (a: RemoteAgent) =>
    run(`stop:${shortId(a)}`, async () => {
      const id = shortId(a);
      const d = await api("/remote/agents/stop", {
        method: "POST",
        body: JSON.stringify({ id, pid: a.pid, kind: a.kind }),
      });
      if (!d.ok) throw new Error(d.output ?? `could not stop ${id}`);
      return `stopped ${id}`;
    });

  // ghost rows (no live process) can't be stopped — archive the registry entry
  const cleanOne = (id: string) =>
    run(`clean:${id}`, async () => {
      const d = await api("/remote/agents/clean", { method: "POST", body: JSON.stringify({ id }) });
      return d.ok ? `cleared ghost entry ${id}` : `nothing to clear for ${id}`;
    });

  const stopAll = () =>
    run("stop-all", async () => {
      const d = await api("/remote/agents/stop-all", { method: "POST" });
      const ok = (d.results as Array<{ ok: boolean }>).filter((r) => r.ok).length;
      return `stopped ${ok}/${d.results.length} agent(s)`;
    });

  const nameValid = /^[A-Za-z0-9._-]+$/.test(name.trim());

  return (
    <section className="mt-8">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h2 className="th">
            Mac Studio
            {host && (
              <span
                className="ml-2 font-normal normal-case tracking-normal text-[var(--text-3)]"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {host}
              </span>
            )}
          </h2>
          {status && (
            <span className="relative" ref={infoRef}>
              <button
                onClick={() => setShowInfo((v) => !v)}
                aria-label="host details"
                title="host details"
                className="flex h-[18px] w-[18px] items-center justify-center rounded-full border border-[var(--line-strong)] text-[10px] font-semibold text-[var(--text-3)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-1)]"
              >
                i
              </button>
              {showInfo && (
                <div
                  className="panel absolute left-0 top-[26px] z-40 w-max min-w-72 px-4 py-3 text-[11px]"
                  style={{ fontFamily: "var(--font-mono)" }}
                >
                  <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2">
                    <dt className="text-[var(--text-3)]">version</dt>
                    <dd className="text-[var(--text-2)]">{status.version ?? "?"}</dd>
                    <dt className="text-[var(--text-3)]">org</dt>
                    <dd className="text-[var(--text-2)]">{status.org ?? "?"}</dd>
                    <dt className="text-[var(--text-3)]">email</dt>
                    <dd className="whitespace-nowrap text-[var(--text-2)]">{status.email ?? "?"}</dd>
                    <dt className="text-[var(--text-3)]">model</dt>
                    <dd className="text-[var(--text-2)]">{status.model ?? "default"}</dd>
                    {status.mcp && (
                      <>
                        <dt className="text-[var(--text-3)]">mcp</dt>
                        <dd className="whitespace-nowrap">
                          <span className="text-[var(--ok)]">{status.mcp.connected} connected</span>
                          {status.mcp.needAuth > 0 && (
                            <span className="text-[var(--warn)]"> · {status.mcp.needAuth} need auth</span>
                          )}
                          {status.mcp.failed > 0 && (
                            <span className="text-[var(--danger)]"> · {status.mcp.failed} failed</span>
                          )}
                        </dd>
                      </>
                    )}
                    {status.usage?.session && <QuotaBar label="limit 5h" win={status.usage.session} />}
                    {status.usage?.week && <QuotaBar label="limit 7d" win={status.usage.week} />}
                    {status.usage?.weekOpus && (
                      <QuotaBar label="7d opus" win={status.usage.weekOpus} />
                    )}
                    {status.usage?.weekSonnet && (
                      <QuotaBar label="7d sonnet" win={status.usage.weekSonnet} />
                    )}
                  </dl>
                </div>
              )}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {armStopAll ? (
            <>
              <span className="text-[11px] text-[var(--danger)]">
                stop all {agents?.length ?? 0} agent(s)?
              </span>
              <button onClick={() => void stopAll()} disabled={busy !== undefined} className="btn btn-danger">
                {busy === "stop-all" ? "stopping…" : "confirm"}
              </button>
              <button onClick={() => setArmStopAll(false)} disabled={busy !== undefined} className="btn btn-outline">
                cancel
              </button>
            </>
          ) : (
            <button
              onClick={() => setArmStopAll(true)}
              disabled={busy !== undefined || !agents || agents.length === 0}
              className="btn btn-danger"
            >
              stop ALL
            </button>
          )}
          <button onClick={() => void refresh()} disabled={loading || busy !== undefined} className="btn btn-outline">
            {loading ? "refreshing…" : "refresh"}
          </button>
        </div>
      </div>

      <div className="panel">
        {/* feedback */}
        {error && (
          <p className="border-b border-[var(--line)] px-4 py-3 text-xs text-[var(--danger)]">{error}</p>
        )}
        {notice && !error && (
          <p className="border-b border-[var(--line)] px-4 py-3 text-xs text-[var(--ok)]">{notice}</p>
        )}

        {/* agent list */}
        {agents === undefined && !error ? (
          <p className="px-4 py-4 text-xs text-[var(--text-3)]">{loading ? "contacting host…" : "—"}</p>
        ) : agents !== undefined && agents.length === 0 ? (
          <p className="px-4 py-4 text-xs text-[var(--text-3)]">no agents running</p>
        ) : agents !== undefined ? (
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                <th className="th px-4 py-2 text-left">Name</th>
                <th className="th px-3 py-2 text-left">Kind</th>
                <th className="th px-3 py-2 text-left">Model</th>
                <th className="th px-3 py-2 text-left">Status</th>
                <th className="th px-3 py-2 text-left">Context</th>
                <th className="th px-3 py-2 text-left">Started</th>
                <th className="th px-3 py-2 text-left">Id</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => {
                const id = shortId(a);
                const status = statusOf(a);
                return (
                  <Fragment key={a.sessionId ?? a.name}>
                  <tr className="border-t border-[var(--line)]">
                    <td className="w-full min-w-[12rem] max-w-0 px-4 py-2 text-[var(--text-2)]">
                      <div className="truncate" title={a.intent}>
                        {a.name ?? (
                          <span style={{ fontFamily: "var(--font-mono)" }} title={a.title}>
                            {id}
                          </span>
                        )}
                      </div>
                      {a.detail && (
                        <div
                          className="flex min-w-0 gap-1.5 text-[11px] text-[var(--text-3)]"
                          data-tip={a.detail}
                          // instant tooltip, only when the line is actually cut off
                          onMouseEnter={(e) => {
                            const text = e.currentTarget.firstElementChild as HTMLElement | null;
                            e.currentTarget.classList.toggle("tip", !!text && text.scrollWidth > text.clientWidth);
                          }}
                        >
                          <span className="truncate">{a.detail}</span>
                          {a.detailAt && <span className="shrink-0 tabular-nums">· {agoShort(a.detailAt)}</span>}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[var(--text-2)]">{a.kind ?? "?"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-[var(--text-2)]" style={{ fontFamily: "var(--font-mono)" }}>
                      {shortModel(a.model) ?? ""}
                    </td>
                    <td
                      className="whitespace-nowrap px-3 py-2"
                      style={{ color: `var(${STATUS_VAR[status] ?? "--text-2"})` }}
                    >
                      <span
                        className={a.status || a.state ? "tip tip-down cursor-help" : undefined}
                        data-tip={[a.state && `job state: ${a.state}`, a.status && `process: ${a.status}`]
                          .filter(Boolean)
                          .join(" · ")}
                      >
                        {status}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      {a.contextPct !== undefined ? (
                        <ContextCell
                          pct={a.contextPct}
                          window={a.contextWindow}
                          estimateTitle={
                            a.contextWindow
                              ? `context window ~${a.contextPct}% used, estimated from the transcript (${fmtWindow(a.contextTokens ?? 0)} of ${fmtWindow(a.contextWindow)}; window from ${a.contextWindowSource ?? "default"})`
                              : undefined
                          }
                        />
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[var(--text-3)]">{startedAt(a.startedAt)}</td>
                    <td
                      className="px-3 py-2 text-[11px] text-[var(--text-3)]"
                      style={{ fontFamily: "var(--font-mono)" }}
                    >
                      {id}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      {a.pid !== undefined ? (
                        <button
                          onClick={() => void stopOne(a)}
                          disabled={busy !== undefined}
                          title={
                            a.kind === "interactive"
                              ? "Interactive session — stopping kills its process (like closing the terminal)"
                              : undefined
                          }
                          className="btn btn-danger"
                        >
                          {busy === `stop:${id}` ? "stopping…" : "stop"}
                        </button>
                      ) : (
                        <button
                          onClick={() => void cleanOne(id)}
                          disabled={busy !== undefined}
                          title="No live process behind this entry — archive the stale registry row (reversible, transcript untouched)"
                          className="btn btn-outline"
                        >
                          {busy === `clean:${id}` ? "clearing…" : "clear"}
                        </button>
                      )}
                    </td>
                  </tr>
                  {a.subagents?.map((sub) => <SubagentRow key={sub.id} sub={sub} />)}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        ) : null}

        {/* actions */}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--line)] px-4 py-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && nameValid && busy === undefined && void start()}
            placeholder="agent name"
            className="input w-44"
          />
          {/* mirrors the CLI's /model picker: Default · Opus · Fable · Sonnet · Sonnet (1M) · Haiku */}
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            title="Model for the new agent — Default uses the host's setting (Opus 4.8 with 1M context)"
            className="input cursor-pointer"
          >
            <option value="default">model: default</option>
            <option value="opus">opus</option>
            <option value="fable">fable</option>
            <option value="sonnet">sonnet</option>
            <option value="sonnet[1m]">sonnet (1M context)</option>
            <option value="haiku">haiku</option>
          </select>
          <span
            className="tip flex cursor-pointer select-none items-center gap-1.5 text-[11px] text-[var(--text-2)]"
            data-tip="Unattended: the agent runs fully autonomously (--dangerously-skip-permissions) — it never pauses to ask before running commands or editing files. Use for overnight/forge runs; only safe because the agent account has no admin rights."
            onClick={() => setUnattended((v) => !v)}
          >
            <span role="switch" aria-checked={unattended} aria-label="unattended" className="toggle" />
            <span className={unattended ? "font-medium text-[var(--accent)]" : ""}>unattended</span>
          </span>
          <button
            onClick={() => void start()}
            disabled={!nameValid || busy !== undefined}
            title={
              unattended
                ? "Runs autonomously — skips ALL permission prompts"
                : "Agent pauses for permission prompts"
            }
            className={`btn ${unattended ? "btn-warn" : "btn-solid"}`}
          >
            {busy === "start" ? "starting…" : unattended ? "start UNATTENDED" : "start agent"}
          </button>
          {name.trim().length > 0 && !nameValid && (
            <span className="text-[10px] text-[var(--danger)]">
              only letters, digits, dots, dashes and underscores — no spaces
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
