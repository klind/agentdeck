import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { findTranscript } from "./feeds/jsonl.js";
import { getDerived } from "./sessionStore.js";

/**
 * Session drill-down for the UI: the last ~25 meaningful transcript events
 * (untruncated enough to actually read) plus the aggregated stats.
 */
const TAIL_BYTES = 256 * 1024;
const MAX_EVENTS = 25;
const MAX_TEXT = 600;

interface DetailEvent {
  ts?: string;
  type: "prompt" | "assistant" | "tool" | "error";
  text: string;
}

export function registerDetailRoutes(app: Express): void {
  app.get("/sessions/:id/detail", (req: Request, res: Response) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9-]+$/.test(id)) {
      res.status(400).json({ error: "bad session id" });
      return;
    }
    const file = findTranscript(id);
    if (!file) {
      res.status(404).json({ error: "no transcript known for this session" });
      return;
    }

    let chunk: string;
    try {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, "r");
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      chunk = buf.toString("utf8");
    } catch (err) {
      res.status(500).json({ error: `failed to read transcript: ${String(err)}` });
      return;
    }

    const events: DetailEvent[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      extractEvents(rec, events);
    }

    res.json({ events: events.slice(-MAX_EVENTS), derived: getDerived(id) });
  });
}

function extractEvents(rec: Record<string, unknown>, out: DetailEvent[]): void {
  const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
  const type = (rec.type ?? rec.role) as string | undefined;

  if (type === "user") {
    const text = userText(rec.message);
    if (text) out.push({ ts, type: "prompt", text: trunc(text) });
    return;
  }

  if (type === "assistant") {
    const m = rec.message;
    if (!m || typeof m !== "object") return;
    const content = (m as Record<string, unknown>).content;
    if (typeof content === "string") {
      if (content.trim()) out.push({ ts, type: "assistant", text: trunc(content) });
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const block = b as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        out.push({ ts, type: "assistant", text: trunc(block.text) });
      } else if (block.type === "tool_use") {
        const name = typeof block.name === "string" ? block.name : "tool";
        out.push({ ts, type: "tool", text: `${name}${toolArg(block.input)}` });
      }
    }
    return;
  }

  if (type === "system" && rec.subtype === "api_error") {
    const text = typeof rec.content === "string" ? rec.content : "API error";
    out.push({ ts, type: "error", text: trunc(text) });
  }
}

function userText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  for (const b of content) {
    if (b && typeof b === "object") {
      const block = b as Record<string, unknown>;
      if (block.type === "tool_result") return undefined; // tool echo, not a prompt
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        return block.text;
      }
    }
  }
  return undefined;
}

function toolArg(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  if (typeof i.command === "string") return `: ${trunc(i.command, 200)}`;
  if (typeof i.file_path === "string") return `: ${path.basename(i.file_path)}`;
  if (typeof i.path === "string") return `: ${path.basename(i.path)}`;
  if (typeof i.pattern === "string") return `: ${trunc(i.pattern, 80)}`;
  if (typeof i.description === "string") return `: ${trunc(i.description, 120)}`;
  return "";
}

function trunc(s: string, n: number = MAX_TEXT): string {
  const flat = s.trim();
  return flat.length <= n ? flat : flat.slice(0, n) + "…";
}
