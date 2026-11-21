import type { Express, Request, Response } from "express";
import { bus } from "../bus.js";
import { setReported } from "../sessionStore.js";

/**
 * Feed 1 — HTTP hooks.
 *
 * Configure Claude Code (see claude-hooks.example.json) to POST lifecycle
 * events here. We accept ANY event name as a path segment and normalize the
 * body defensively, since the exact hook payload field names are not fully
 * documented and may vary by version. The raw body is always preserved.
 *
 * We respond 200 with an empty JSON body so Claude Code treats the hook as a
 * successful, non-blocking call.
 */
export function registerHookRoutes(app: Express): void {
  // Statusline payload forwarded by scripts/statusline.sh — carries Claude
  // Code's own exact session stats (cost, lines, context %).
  app.post("/statusline", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = pickString(body, ["session_id", "sessionId"]);
    if (sessionId) {
      const cost = isRecord(body.cost) ? body.cost : {};
      const ctx = isRecord(body.context_window) ? body.context_window : {};
      const model = isRecord(body.model) ? body.model : {};
      setReported(sessionId, {
        costUsd: pickNumber(cost, ["total_cost_usd"]),
        linesAdded: pickNumber(cost, ["total_lines_added"]),
        linesRemoved: pickNumber(cost, ["total_lines_removed"]),
        contextPct: pickNumber(ctx, ["used_percentage"]),
        contextWindow: pickNumber(ctx, ["context_window_size"]),
        modelDisplay: pickString(model, ["display_name"]),
        ts: Date.now(),
      });
    }
    res.status(200).json({});
  });

  app.post("/hooks/:event", (req: Request, res: Response) => {
    const event = req.params.event;
    const body = (req.body ?? {}) as Record<string, unknown>;

    bus.publish({
      source: "hook",
      type: event,
      agentId: pickString(body, ["session_id", "sessionId", "agent_id", "subagent_id"]),
      label: pickString(body, ["description", "label", "tool_name", "toolName", "message"]),
      ts: Date.now(),
      payload: body,
    });

    res.status(200).json({});
  });
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
