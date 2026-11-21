import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { bus } from "../bus.js";
import { ingestLine } from "../sessionStore.js";

/**
 * Feed 3 — tail session transcript JSONL files, and feed every line into the
 * per-session aggregator (sessionStore).
 *
 *   ${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<slug>/<session-id>.jsonl
 *
 * Two distinct concerns are handled here:
 *
 *  - EVENT STREAM: only lines appended AFTER the server started are published to
 *    the bus (so the UI's stream shows live activity, not 400 lines of history).
 *  - AGGREGATION: cumulative stats (tokens, turns, cost…) need the WHOLE file.
 *    To stay cheap, we DON'T read history for every old transcript — only for
 *    sessions that are actually active (hydrateSession(), called by the poller).
 *
 * Bookkeeping per file:
 *   historyEnd    = byte size when first observed; [0, historyEnd) is "history"
 *   ingestedBytes = how far we've ingested+streamed; starts at historyEnd
 * So appends ([historyEnd, …)) are always new → ingest + emit. History is only
 * touched by hydrateSession() → ingest, never emit. No overlap, no double-count.
 */
const INCLUDE_RAW = process.env.JSONL_INCLUDE_RAW === "1";

const historyEnd = new Map<string, number>();
const ingestedBytes = new Map<string, number>();
const fileBySession = new Map<string, string>();
const hydrated = new Set<string>();

export function startJsonlTailer(): () => void {
  const root = resolveProjectsRoot();

  if (!fs.existsSync(root)) {
    bus.publish({ source: "jsonl", type: "info", ts: Date.now(), payload: `projects dir not found: ${root}` });
    return () => {};
  }

  for (const file of walkJsonl(root)) {
    const size = safeSize(file);
    historyEnd.set(file, size);
    ingestedBytes.set(file, size);
    fileBySession.set(sessionIdOf(file), file);
  }

  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const name = filename.toString();
      if (!name.endsWith(".jsonl")) return;
      onChange(path.join(root, name));
    });
  } catch (err) {
    bus.publish({ source: "jsonl", type: "error", ts: Date.now(), payload: `watch failed for ${root}: ${String(err)}` });
    return () => {};
  }

  bus.publish({ source: "jsonl", type: "info", ts: Date.now(), payload: `tailing ${root}` });
  return () => watcher.close();
}

/** Path of a session's transcript, if the tailer knows it. */
export function findTranscript(sessionId: string): string | undefined {
  return fileBySession.get(sessionId);
}

export interface TranscriptSession {
  id: string;
  file: string;
  /** epoch millis of the last write — proxy for "last activity" */
  mtimeMs: number;
  /** epoch millis the transcript was created — proxy for "session started" */
  birthtimeMs: number;
  /** owning session id — set only for subagent sidechains */
  parentId?: string;
}

export interface SubagentMeta {
  agentType?: string;
  description?: string;
}

// agent-<id>.meta.json is written once at spawn — cache successful reads forever
const metaCache = new Map<string, SubagentMeta>();

/** The spawn metadata next to a subagent transcript, if present. */
export function subagentMetaFor(file: string): SubagentMeta | undefined {
  const cached = metaCache.get(file);
  if (cached) return cached;
  try {
    const raw = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const meta: SubagentMeta = {
      agentType: typeof raw.agentType === "string" ? raw.agentType : undefined,
      description: typeof raw.description === "string" ? raw.description : undefined,
    };
    metaCache.set(file, meta);
    return meta;
  } catch {
    return undefined; // not written yet (or gone) — retry on a later poll
  }
}

/**
 * Subagent transcripts live INSIDE their session's directory:
 *   <projects>/<slug>/<session-id>/subagents/agent-<id>.jsonl
 */
function subagentParentOf(file: string): string | undefined {
  const dir = path.dirname(file);
  if (path.basename(dir) !== "subagents") return undefined;
  return path.basename(path.dirname(dir));
}

/**
 * Every transcript the tailer knows about (startup walk + watcher), with fresh
 * stat() times. This is the durable session roster: it covers interactive AND
 * background sessions from EVERY install (CLI and desktop app write to the same
 * projects dir), and it survives the registry resets that `claude agents
 * --json` suffers on auto-update.
 */
export function listTranscriptSessions(): TranscriptSession[] {
  const out: TranscriptSession[] = [];
  for (const [id, file] of fileBySession) {
    // subagent sidechains are listed too, tied to their owning session; an
    // agent-*.jsonl OUTSIDE a subagents/ dir has no parent to hang it on — skip
    const parentId = subagentParentOf(file);
    if (id.startsWith("agent-") && !parentId) continue;
    try {
      const st = fs.statSync(file);
      out.push({ id, file, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || st.mtimeMs, parentId });
    } catch {
      // file vanished (cleanup) — skip
    }
  }
  return out;
}

/**
 * Ingest a session's pre-server-start history into the aggregator, once. Called
 * by the poller for each active session so cumulative stats are complete.
 */
export function hydrateSession(sessionId: string): void {
  if (hydrated.has(sessionId)) return;
  const file = fileBySession.get(sessionId);
  if (!file) return; // not mapped yet — retry on a later poll
  hydrated.add(sessionId);

  const end = historyEnd.get(file) ?? 0;
  if (end <= 0) return; // brand-new session: already fully ingested by the tailer

  const chunk = readRange(file, 0, end);
  for (const line of chunk.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const entry = tryParse(t);
    if (entry) ingestLine(sessionId, entry);
  }
}

function onChange(file: string): void {
  if (!ingestedBytes.has(file)) {
    // new file created after startup → everything is new
    historyEnd.set(file, 0);
    ingestedBytes.set(file, 0);
    fileBySession.set(sessionIdOf(file), file);
  }

  const size = safeSize(file);
  const from = ingestedBytes.get(file) ?? 0;
  if (size <= from) {
    if (size < from) {
      ingestedBytes.set(file, size);
      historyEnd.set(file, Math.min(historyEnd.get(file) ?? 0, size));
    }
    return;
  }

  const chunk = readRange(file, from, size);
  ingestedBytes.set(file, size);

  const sessionId = sessionIdOf(file);
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const entry = tryParse(trimmed);
    if (!entry) continue;
    ingestLine(sessionId, entry); // aggregate
    publishEvent(sessionId, entry as Record<string, unknown>); // stream (append = always new)
  }
}

function publishEvent(sessionId: string, rec: Record<string, unknown>): void {
  const type =
    (typeof rec.type === "string" && rec.type) || (typeof rec.role === "string" && rec.role) || "line";
  bus.publish({
    source: "jsonl",
    type: String(type),
    agentId: sessionId,
    label: summarizeLine(rec),
    ts: Date.now(),
    payload: INCLUDE_RAW ? rec : undefined,
  });
}

/** Turn a transcript line into a short human-readable summary for the stream. */
function summarizeLine(rec: Record<string, unknown>): string | undefined {
  const type = (rec.type ?? rec.role) as string | undefined;
  switch (type) {
    case "assistant":
      return summarizeAssistant(rec.message);
    case "user":
      return summarizeUser(rec);
    case "ai-title":
      return typeof rec.aiTitle === "string" ? `“${trunc(rec.aiTitle, 60)}”` : undefined;
    case "last-prompt":
      return typeof rec.lastPrompt === "string" ? `“${trunc(rec.lastPrompt, 60)}”` : undefined;
    case "queue-operation":
      return typeof rec.operation === "string" ? rec.operation : undefined;
    case "system":
      return typeof rec.subtype === "string" ? rec.subtype : undefined;
    case "file-history-snapshot":
      return "file snapshot";
    case "attachment":
      return "attachment";
    default:
      return undefined;
  }
}

function summarizeAssistant(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return trunc(content, 80);
  if (!Array.isArray(content)) return undefined;

  let last: string | undefined;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const block = b as Record<string, unknown>;
    if (block.type === "tool_use") last = `→ ${typeof block.name === "string" ? block.name : "tool"}${toolArg(block.input)}`;
    else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) last = trunc(block.text.trim(), 80);
    else if (block.type === "thinking") last = "thinking…";
  }
  return last;
}

function summarizeUser(rec: Record<string, unknown>): string | undefined {
  if (rec.toolUseResult) return "tool result";
  const m = rec.message;
  if (m && typeof m === "object") {
    const c = (m as Record<string, unknown>).content;
    if (typeof c === "string") return trunc(c, 80);
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && typeof b === "object") {
          const block = b as Record<string, unknown>;
          if (block.type === "tool_result") return "tool result";
          if (block.type === "text" && typeof block.text === "string") return trunc(block.text, 80);
        }
      }
    }
  }
  return undefined;
}

function toolArg(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  if (typeof i.command === "string") return `: ${trunc(i.command, 60)}`;
  if (typeof i.file_path === "string") return `: ${path.basename(i.file_path)}`;
  if (typeof i.path === "string") return `: ${path.basename(i.path)}`;
  if (typeof i.pattern === "string") return `: ${trunc(i.pattern, 40)}`;
  if (typeof i.description === "string") return `: ${trunc(i.description, 50)}`;
  return "";
}

function trunc(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= n ? flat : flat.slice(0, n) + "…";
}

// ---- helpers ----

function resolveProjectsRoot(): string {
  const base = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

function sessionIdOf(file: string): string {
  return path.basename(file, ".jsonl");
}

function safeSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function readRange(file: string, start: number, end: number): string {
  if (end <= start) return "";
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return "";
  }
}

function tryParse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function* walkJsonl(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkJsonl(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield full;
  }
}
