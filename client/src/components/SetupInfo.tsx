import { useEffect, useRef, useState } from "react";

const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:4000";

interface SetupCheck {
  id: string;
  label: string;
  status: "ok" | "fail" | "optional";
  detail: string;
  fix?: string;
}

const STATUS_ICON: Record<SetupCheck["status"], { glyph: string; color: string }> = {
  ok: { glyph: "✓", color: "--ok" },
  fail: { glyph: "✗", color: "--danger" },
  optional: { glyph: "○", color: "--text-3" },
};

/**
 * Header ⓘ — live checklist of everything this dashboard needs to work:
 * ssh to the Mac Studio, claude auth there, local statusline, CLI, hooks.
 * Each item is probed by the server, not assumed.
 */
export function SetupInfo() {
  const [open, setOpen] = useState(false);
  const [checks, setChecks] = useState<SetupCheck[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const ref = useRef<HTMLSpanElement | null>(null);

  const load = (fresh: boolean) => {
    setLoading(true);
    fetch(`${API}/setup/check${fresh ? "?fresh=1" : ""}`)
      .then((r) => r.json())
      .then((d) => {
        const list = d.checks as SetupCheck[];
        // browser-side requirement appended locally
        list.push({
          id: "browser-notify",
          label: "Browser notifications (optional)",
          status: Notification.permission === "granted" ? "ok" : "optional",
          detail: "Desktop alerts when an agent needs input or errors.",
          fix: "Flip the 🔔 notify toggle and allow notifications when the browser asks.",
        });
        setChecks(list);
      })
      .catch(() => setChecks(undefined))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (open && !checks) load(false);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const failing = checks?.filter((c) => c.status === "fail").length ?? 0;

  return (
    <span className="relative" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label="setup requirements"
        title="What this dashboard needs to work"
        className={`flex h-[18px] w-[18px] items-center justify-center rounded-full border text-[10px] font-semibold transition-colors ${
          failing > 0
            ? "border-[var(--danger)] text-[var(--danger)]"
            : "border-[var(--line-strong)] text-[var(--text-3)] hover:border-[var(--accent)] hover:text-[var(--text-1)]"
        }`}
      >
        i
      </button>

      {open && (
        <div className="panel absolute left-0 top-[26px] z-40 w-[460px] px-4 py-3 text-[11px]">
          <div className="mb-2 flex items-center justify-between">
            <span className="th">Setup requirements</span>
            <button onClick={() => load(true)} disabled={loading} className="btn btn-outline">
              {loading ? "checking…" : "re-check"}
            </button>
          </div>

          {!checks ? (
            <p className="py-2 text-[var(--text-3)]">{loading ? "probing…" : "couldn't load checks"}</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {checks.map((c) => {
                const icon = STATUS_ICON[c.status];
                return (
                  <li key={c.id} className="flex items-start gap-2.5">
                    <span
                      className="mt-px w-3 shrink-0 text-center font-bold"
                      style={{ color: `var(${icon.color})` }}
                    >
                      {icon.glyph}
                    </span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-semibold text-[var(--text-1)]">{c.label}</span>
                      <span className="text-[var(--text-3)]">{c.detail}</span>
                      {c.status !== "ok" && c.fix && (
                        <span
                          className="break-words text-[var(--warn)]"
                          style={{ fontFamily: "var(--font-mono)" }}
                        >
                          fix: {c.fix}
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </span>
  );
}
