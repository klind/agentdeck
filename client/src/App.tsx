import { useEffect, useRef, useState } from "react";
import { useAgentSocket } from "./useAgentSocket";
import { AgentTable } from "./components/AgentTable";
import { EventLog } from "./components/EventLog";
import { RemoteAgents } from "./components/RemoteAgents";
import { SessionDetail } from "./components/SessionDetail";
import { SetupInfo } from "./components/SetupInfo";
import { ProjectsOverview } from "./components/ProjectsOverview";
import type { AgentInfo } from "./types";

const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:4000";

const THEMES = ["magma", "cobalt"] as const;
type Theme = (typeof THEMES)[number];
type Mode = "dark" | "light";

function initialTheme(): Theme {
  const saved = localStorage.getItem("cui-theme");
  return (THEMES as readonly string[]).includes(saved ?? "") ? (saved as Theme) : "magma";
}

function initialMode(): Mode {
  const saved = localStorage.getItem("cui-mode");
  if (saved === "dark" || saved === "light") return saved;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

// ── account quota (same account drives local + Studio) ──────────────
interface QuotaWindow {
  pct: number;
  resetsAt?: string;
}
interface AccountUsage {
  session?: QuotaWindow;
  week?: QuotaWindow;
  weekSonnet?: QuotaWindow;
  weekOpus?: QuotaWindow;
}

function HeaderQuota({ usage }: { usage: AccountUsage }) {
  const bar = (label: string, win?: QuotaWindow) => {
    if (!win) return null;
    const clamped = Math.max(0, Math.min(100, Math.round(win.pct)));
    const tone = clamped >= 85 ? "--danger" : clamped >= 60 ? "--warn" : "--ok";
    return (
      <span className="flex items-center gap-1.5">
        <span className="text-[var(--text-3)]">{label}</span>
        <span className="ctx-track w-14">
          <span className="ctx-fill" style={{ width: `${clamped}%`, background: `var(${tone})` }} />
        </span>
        <span className="tabular-nums text-[var(--text-2)]">{clamped}%</span>
      </span>
    );
  };
  const resets = usage.session?.resetsAt
    ? new Date(usage.session.resetsAt).toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : undefined;
  return (
    <span
      className="tip tip-down flex items-center gap-4 text-[11px]"
      style={{ fontFamily: "var(--font-mono)" }}
      data-tip={`Account rate-limit usage for your Claude account.${resets ? ` 5h window resets ${resets}.` : ""} Thresholds: green <60%, amber <85%, red above.`}
    >
      {bar("5h", usage.session)}
      {bar("7d", usage.week)}
    </span>
  );
}

// ── desktop notifications ────────────────────────────────────────────
const ATTENTION_STATES = new Set(["blocked", "waiting"]);
const RECENT_ERROR_MS = 10 * 60_000;

interface AgentWatch {
  attention: boolean;
  errors: number;
}

function snapshotOf(agents: AgentInfo[]): Map<string, AgentWatch> {
  const m = new Map<string, AgentWatch>();
  for (const a of agents) {
    // subagent errors are usually auto-retried and their rows are ephemeral —
    // notify on sessions only, like before subagents joined the roster
    if (a.stale || a.parentId) continue;
    m.set(a.id, {
      attention: Boolean(a.waitingFor) || ATTENTION_STATES.has((a.state ?? "").toLowerCase()),
      errors: a.derived?.errors ?? 0,
    });
  }
  return m;
}

function useDesktopNotifications(agents: AgentInfo[], enabled: boolean) {
  const prevRef = useRef<Map<string, AgentWatch> | undefined>(undefined);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = snapshotOf(agents);
    // first snapshot is baseline only — never notify about pre-existing state
    if (!prev || !enabled || Notification.permission !== "granted") return;

    for (const a of agents) {
      if (a.stale || a.parentId) continue;
      const cur = prevRef.current.get(a.id);
      const before = prev.get(a.id);
      if (!cur || !before) continue;
      const label = a.label ?? a.id.slice(0, 8);

      if (cur.attention && !before.attention) {
        new Notification(`⏸ ${label}`, {
          body: a.waitingFor ? `waiting: ${a.waitingFor}` : "needs input or permission",
          tag: `${a.id}-attention`,
        });
      }
      const lastErr = a.derived?.lastErrorAt;
      if (cur.errors > before.errors && lastErr && Date.now() - lastErr < RECENT_ERROR_MS) {
        new Notification(`⚠ ${label}`, {
          body: `error during the session (${cur.errors} total)`,
          tag: `${a.id}-error`,
        });
      }
    }
  }, [agents, enabled]);
}

export default function App() {
  const { connected, agents, events } = useAgentSocket();
  const active = agents.filter((a) => !a.stale);
  const stale = agents.filter((a) => a.stale);

  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [showStream, setShowStream] = useState(false);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [mode, setMode] = useState<Mode>(initialMode);
  const [usage, setUsage] = useState<AccountUsage | undefined>(undefined);
  const [notify, setNotify] = useState(() => localStorage.getItem("cui-notify") === "1");
  const [localCollapsed, setLocalCollapsed] = useState(
    () => localStorage.getItem("cui-local-collapsed") === "1",
  );

  const toggleLocalCollapsed = () =>
    setLocalCollapsed((v) => {
      localStorage.setItem("cui-local-collapsed", v ? "0" : "1");
      return !v;
    });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.mode = mode;
    localStorage.setItem("cui-theme", theme);
    localStorage.setItem("cui-mode", mode);
  }, [theme, mode]);

  // the Mac Studio panel only exists when the server has REMOTE_AGENT_HOST set
  const [remoteEnabled, setRemoteEnabled] = useState(false);
  useEffect(() => {
    fetch(`${API}/remote/info`)
      .then((r) => r.json())
      .then((d: { enabled?: boolean }) => setRemoteEnabled(d.enabled === true))
      .catch(() => {});
  }, []);

  // account quota for the header, refreshed every minute
  useEffect(() => {
    let timer: ReturnType<typeof setInterval>;
    const load = () =>
      fetch(`${API}/account/usage`)
        .then((r) => r.json())
        .then((d) => setUsage(d as AccountUsage))
        .catch(() => {});
    void load();
    timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, []);

  useDesktopNotifications(agents, notify);

  const toggleNotify = async () => {
    if (!notify) {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return;
    }
    const next = !notify;
    setNotify(next);
    localStorage.setItem("cui-notify", next ? "1" : "0");
  };

  // toggle: clicking the selected row again clears the filter
  const selectAgent = (id: string) => setSelectedId((cur) => (cur === id ? undefined : id));

  // Subagent rows leave the roster ~10 min after their last write; keep the
  // last snapshot so an open detail panel doesn't unmount mid-read (the detail
  // endpoint still serves the transcript from disk).
  const liveSelected = agents.find((a) => a.id === selectedId);
  const lastSelectedRef = useRef<AgentInfo | undefined>(undefined);
  if (liveSelected) lastSelectedRef.current = liveSelected;
  const selectedAgent =
    liveSelected ?? (lastSelectedRef.current?.id === selectedId ? lastSelectedRef.current : undefined);

  return (
    <div className="min-h-screen">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-[var(--line)] px-6 py-4">
        <div className="flex items-baseline gap-3">
          <h1 className="wordmark text-xl text-[var(--text-1)]">Agent Monitor</h1>
          <SetupInfo />
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {usage && <HeaderQuota usage={usage} />}
          <span
            className="flex cursor-pointer select-none items-center gap-1.5 text-[11px] text-[var(--text-2)]"
            title="Desktop notifications when an agent needs input or errors"
            onClick={() => void toggleNotify()}
          >
            <span role="switch" aria-checked={notify} aria-label="notifications" className="toggle" />
            <span className={notify ? "font-medium text-[var(--accent)]" : ""}>🔔 notify</span>
          </span>
          <div className="seg" role="group" aria-label="theme">
            {THEMES.map((t) => (
              <button key={t} aria-pressed={theme === t} onClick={() => setTheme(t)}>
                {t}
              </button>
            ))}
          </div>
          <button
            onClick={() => setMode((m) => (m === "dark" ? "light" : "dark"))}
            className="btn btn-outline"
            title={`switch to ${mode === "dark" ? "light" : "dark"} mode`}
          >
            {mode === "dark" ? "☀ light" : "☾ dark"}
          </button>
          <button onClick={() => setShowStream((v) => !v)} className="btn btn-outline">
            {showStream ? "Hide events" : "Show events"}
          </button>
          <span
            className={`flex items-center gap-2 text-xs ${connected ? "text-[var(--ok)]" : "text-[var(--danger)]"}`}
          >
            <span className="dot" />
            {connected ? "connected" : "disconnected"}
          </span>
        </div>
      </header>

      <main className={`grid gap-6 p-6 ${showStream ? "lg:grid-cols-[1fr_380px]" : "grid-cols-1"}`}>
        <section>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="th">
              <button
                onClick={toggleLocalCollapsed}
                aria-expanded={!localCollapsed}
                className="th flex cursor-pointer select-none items-baseline hover:text-[var(--text-2)]"
                title={localCollapsed ? "expand local agents" : "collapse local agents"}
              >
                <span
                  aria-hidden
                  className="mr-1.5 inline-block w-3 transition-transform"
                  style={{ transform: localCollapsed ? "rotate(-90deg)" : undefined }}
                >
                  ▾
                </span>
                Local agents
                <span className="ml-2 font-normal normal-case tracking-normal text-[var(--text-3)]">
                  this machine{localCollapsed ? ` · ${active.length} active` : ""}
                </span>
              </button>
            </h2>
          </div>
          {localCollapsed ? null : active.length === 0 ? (
            <div className="rounded-[var(--radius)] border border-dashed border-[var(--line-strong)] p-10 text-center text-sm text-[var(--text-3)]">
              No agents running. Live events from hooks &amp; transcripts will still appear in the
              event stream.
            </div>
          ) : (
            <AgentTable agents={active} selectedId={selectedId} onSelect={selectAgent} />
          )}

          {!localCollapsed && stale.length > 0 && (
            <details className="mt-6">
              <summary className="th cursor-pointer select-none hover:text-[var(--text-2)]">
                {stale.length} inactive session{stale.length === 1 ? "" : "s"}
              </summary>
              <div className="mt-4 opacity-60">
                <AgentTable agents={stale} selectedId={selectedId} onSelect={selectAgent} />
              </div>
            </details>
          )}

          {selectedAgent && (
            <SessionDetail agent={selectedAgent} onClose={() => setSelectedId(undefined)} />
          )}

          {remoteEnabled && <RemoteAgents />}

          <ProjectsOverview agents={agents} notify={notify} />
        </section>

        {showStream && (
          <aside className="h-[calc(100vh-8rem)]">
            <EventLog
              events={events}
              agents={agents}
              selectedAgentId={selectedId}
              onClearSelection={() => setSelectedId(undefined)}
            />
          </aside>
        )}
      </main>
    </div>
  );
}
