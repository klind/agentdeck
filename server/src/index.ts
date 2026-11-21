import "./env.js"; // must stay first: loads .env before other modules read process.env
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { bus } from "./bus.js";
import { registerHookRoutes } from "./feeds/hooks.js";
import { startPoller } from "./feeds/poller.js";
import { startJsonlTailer } from "./feeds/jsonl.js";
import { registerOtelRoutes } from "./feeds/otel.js";
import { registerRemoteRoutes } from "./remote.js";
import { registerUsageRoutes } from "./usage.js";
import { registerDetailRoutes } from "./detail.js";
import { registerSetupRoutes } from "./setup.js";
import { registerCleanupRoute, registerRepoRoutes } from "./repos.js";

const PORT = Number(process.env.PORT ?? 4000);

const app = express();
app.use(express.json({ limit: "8mb" }));

// CORS for the Vite dev UI only — deliberately NOT `*`, because /remote/* can
// start and stop agents and must not be callable from arbitrary websites.
const UI_ORIGINS = new Set(["http://localhost:5173", "http://127.0.0.1:5173"]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && UI_ORIGINS.has(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Methods", "GET,POST");
    res.header("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

// Feed 1: HTTP hooks pushed by Claude Code  ->  POST /hooks/:event
registerHookRoutes(app);
// Feed 4: OTLP/HTTP metrics|logs|traces      ->  POST /otel/v1/*
registerOtelRoutes(app);
// Remote control of the office Mac Studio   ->  /remote/*
registerRemoteRoutes(app);
// Account-level quota for the header        ->  GET /account/usage
registerUsageRoutes(app);
// Per-session drill-down                    ->  GET /sessions/:id/detail
registerDetailRoutes(app);
// Requirements checklist for the header     ->  GET /setup/check
registerSetupRoutes(app);
// Branches and worktrees of every project       ->  GET /repos
registerRepoRoutes(app);
registerCleanupRoute(app);

// The built web app (client/dist, made by `npm start` / `npm run build`).
// Served from the same port, so the UI needs no CORS. In `npm run dev` this
// folder may be missing or stale; Vite serves the UI on :5173 instead.
const CLIENT_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/dist");
const hasClient = fs.existsSync(path.join(CLIENT_DIST, "index.html"));
if (hasClient) {
  app.use(express.static(CLIENT_DIST));
  app.get("/", (_req, res) => res.sendFile(path.join(CLIENT_DIST, "index.html")));
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  bus.addClient(ws);
  ws.on("close", () => bus.removeClient(ws));
  ws.on("error", () => bus.removeClient(ws));
});

// Feed 2: poll `claude agents --json` for the live roster
startPoller();
// Feed 3: tail ~/.claude/projects/**/*.jsonl for activity
startJsonlTailer();

// localhost only: this server reads your Claude data and can drive agents.
server.listen(PORT, "127.0.0.1", () => {
  if (hasClient) console.log(`[agentdeck] app   : http://localhost:${PORT}`);
  console.log(`[agentdeck] http  : http://localhost:${PORT}`);
  console.log(`[agentdeck] ws    : ws://localhost:${PORT}/ws`);
  console.log(`[agentdeck] hooks : POST http://localhost:${PORT}/hooks/:event`);
  console.log(`[agentdeck] otel  : POST http://localhost:${PORT}/otel/v1/{metrics,logs,traces}`);
});
