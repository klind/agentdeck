import type { Express, Request, Response } from "express";
import { bus } from "../bus.js";

/**
 * Feed 4 — OpenTelemetry (OTLP/HTTP) receiver.
 *
 * Point Claude Code's telemetry at this server:
 *   CLAUDE_CODE_ENABLE_TELEMETRY=1
 *   OTEL_METRICS_EXPORTER=otlp
 *   OTEL_LOGS_EXPORTER=otlp
 *   OTEL_EXPORTER_OTLP_PROTOCOL=http/json
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4000/otel
 *
 * The exporter appends /v1/metrics, /v1/logs, /v1/traces to the endpoint.
 *
 * This is a minimal receiver: it acknowledges the OTLP POST with 200 and
 * publishes a small summary to the bus. It does NOT yet decode the full OTLP
 * resource/scope/datapoint tree — that's the next iteration if you want real
 * token/cost charts. (Requires OTEL_EXPORTER_OTLP_PROTOCOL=http/json so the
 * body is JSON we can read; the default http/protobuf would need decoding.)
 */
export function registerOtelRoutes(app: Express): void {
  app.post("/otel/v1/metrics", makeHandler("metrics"));
  app.post("/otel/v1/logs", makeHandler("logs"));
  app.post("/otel/v1/traces", makeHandler("traces"));
}

function makeHandler(kind: string) {
  return (req: Request, res: Response): void => {
    bus.publish({
      source: "otel",
      type: kind,
      ts: Date.now(),
      payload: summarize(req.body),
    });
    res.status(200).json({});
  };
}

function summarize(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null) {
    return { note: "non-JSON OTLP body (set OTEL_EXPORTER_OTLP_PROTOCOL=http/json)" };
  }
  const b = body as Record<string, unknown>;
  const resourceMetrics = Array.isArray(b.resourceMetrics) ? b.resourceMetrics.length : undefined;
  const resourceLogs = Array.isArray(b.resourceLogs) ? b.resourceLogs.length : undefined;
  const resourceSpans = Array.isArray(b.resourceSpans) ? b.resourceSpans.length : undefined;
  return { resourceMetrics, resourceLogs, resourceSpans };
}
