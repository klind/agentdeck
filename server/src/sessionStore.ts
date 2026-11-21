import { WINDOW_1M, WINDOW_DEFAULT, inferWindow } from "./contextWindow.js";
import type { AgentDerived, ReportedStatus } from "./types.js";

/**
 * Per-session aggregator. The JSONL tailer feeds every transcript line through
 * ingestLine(); the poller reads getDerived() and merges the result onto the
 * matching agent card (sessionId === agent.id).
 */
const store = new Map<string, AgentDerived>();

/**
 * One API response can span several transcript lines (one per content block),
 * each repeating the same `message.id` and the same `usage`. Usage and turns
 * must be counted once per message id or cost roughly doubles.
 */
const seenMessageIds = new Map<string, Set<string>>();

export function getDerived(sessionId: string): AgentDerived | undefined {
  return store.get(sessionId);
}

/** Attach the exact stats Claude Code reported via the statusline payload. */
export function setReported(sessionId: string, reported: ReportedStatus): void {
  let s = store.get(sessionId);
  if (!s) {
    s = blank();
    store.set(sessionId, s);
  }
  s.reported = reported;
}

export function ingestLine(sessionId: string, entry: unknown): void {
  let s = store.get(sessionId);
  if (!s) {
    s = blank();
    store.set(sessionId, s);
  }
  let seen = seenMessageIds.get(sessionId);
  if (!seen) {
    seen = new Set();
    seenMessageIds.set(sessionId, seen);
  }
  apply(s, entry as Record<string, unknown>, seen);
}

function blank(): AgentDerived {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    costPartial: false,
    turns: 0,
    queued: 0,
    errors: 0,
    isSidechain: false,
  };
}

// USD per million tokens (base input / output). Source: official Anthropic
// pricing page, https://platform.claude.com/docs/en/about-claude/pricing
// (fetched 2026-06-11). Cache read = 0.1x input, 5-min cache write = 1.25x input
// (applied uniformly in applyUsage). Unknown models -> costPartial.
// NOTE: these are the CURRENT-model rates. Deprecated Opus 4 / 4.1 ($15/$75)
// would need their own entry if those ever appear.
const PRICING: Array<{ match: RegExp; input: number; output: number }> = [
  { match: /fable|mythos/i, input: 10, output: 50 },
  { match: /opus/i, input: 5, output: 25 },
  { match: /sonnet/i, input: 3, output: 15 },
  { match: /haiku/i, input: 1, output: 5 },
];

function rateFor(model?: string): { input: number; output: number } | null {
  if (!model) return null;
  return PRICING.find((p) => p.match.test(model)) ?? null;
}

function apply(s: AgentDerived, e: Record<string, unknown>, seen: Set<string>): void {
  const type = (e.type ?? e.role) as string | undefined;

  switch (type) {
    case "ai-title":
      if (typeof e.aiTitle === "string") s.title = e.aiTitle;
      break;

    case "last-prompt":
      if (typeof e.lastPrompt === "string") s.lastPrompt = e.lastPrompt;
      break;

    case "queue-operation":
      // Leaving the queue is logged as "dequeue" (consumed) or "remove"
      // (popped, e.g. on interrupt) depending on path/version.
      if (e.operation === "enqueue") s.queued++;
      else if (e.operation === "dequeue" || e.operation === "remove") s.queued = Math.max(0, s.queued - 1);
      break;

    case "user":
      str(e, "cwd", (v) => (s.cwd = v));
      str(e, "gitBranch", (v) => (s.gitBranch = v));
      str(e, "permissionMode", (v) => (s.permissionMode = v));
      str(e, "version", (v) => (s.version = v));
      if (e.isSidechain === true) s.isSidechain = true;
      s.activity = "user input";
      break;

    case "assistant": {
      str(e, "cwd", (v) => (s.cwd = v));
      str(e, "gitBranch", (v) => (s.gitBranch = v));
      str(e, "version", (v) => (s.version = v));
      const m = e.message;
      if (m && typeof m === "object") {
        const msg = m as Record<string, unknown>;
        if (typeof msg.model === "string") s.model = msg.model;
        // Count usage/turns once per API response, not per transcript line.
        const msgId = typeof msg.id === "string" ? msg.id : undefined;
        if (!msgId || !seen.has(msgId)) {
          if (msgId) seen.add(msgId);
          s.turns++;
          applyUsage(s, msg.usage);
          applyContext(s, msg.model, msg.usage, e.entrypoint);
        }
        const act = activityFromContent(msg.content);
        if (act) s.activity = act;
      } else {
        s.turns++;
      }
      break;
    }

    case "system":
      if (e.subtype === "api_error") {
        s.errors++;
        s.lastErrorAt = entryTs(e);
      }
      // After /compact (or auto-compact) the last assistant usage still shows
      // the pre-compact prompt until the next API call. The boundary record
      // carries Claude Code's own post-compact token count; use it until then.
      if (e.subtype === "compact_boundary" && isRecord(e.compactMetadata)) {
        const post = num(e.compactMetadata.postTokens);
        if (post > 0) {
          s.contextTokens = post;
          refreshContextPct(s);
        }
      }
      if (Array.isArray(e.hookErrors) && e.hookErrors.length > 0) {
        s.errors += e.hookErrors.length;
        s.lastErrorAt = entryTs(e);
      }
      break;

    case "attachment": {
      str(e, "gitBranch", (v) => (s.gitBranch = v));
      // The model attachment carries the full id ("claude-opus-5-5[1m]"); the
      // assistant lines carry it without the suffix. It is rewritten when the
      // model changes, so it may also shrink the window back to 200k.
      const att = e.attachment;
      if (isRecord(att) && att.type === "model" && isRecord(att.identity)) {
        const id = att.identity.modelId;
        if (typeof id === "string") setContextWindow(s, inferWindow(id, e.entrypoint));
      }
      break;
    }

    case "cost-state":
      // modelUsage is keyed by full model id — a "[1m]" key proves the window
      if (isRecord(e.modelUsage) && Object.keys(e.modelUsage).some((id) => id.includes("[1m]"))) {
        setContextWindow(s, WINDOW_1M);
      }
      break;
  }

  // `/context` output records the window and the current total outright; the
  // total is exact and newer than any assistant usage seen so far
  if (type === "system" && isRecord(e.contextUsage)) {
    const total = num(e.contextUsage.total_tokens);
    if (total > 0) s.contextTokens = total;
    const max = num(e.contextUsage.raw_max_tokens);
    if (max > 0) setContextWindow(s, max);
    else refreshContextPct(s);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function applyUsage(s: AgentDerived, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as Record<string, unknown>;
  const inp = num(u.input_tokens);
  const out = num(u.output_tokens);
  const cr = num(u.cache_read_input_tokens);
  const cc = num(u.cache_creation_input_tokens);

  s.inputTokens += inp;
  s.outputTokens += out;
  s.cacheReadTokens += cr;
  s.cacheCreationTokens += cc;
  s.totalTokens += inp + out + cr + cc;

  const r = rateFor(s.model);
  if (r) {
    // cache reads ~0.1x input, cache writes ~1.25x input
    s.costUsd += (inp * r.input + out * r.output + cr * r.input * 0.1 + cc * r.input * 1.25) / 1e6;
  } else {
    s.costPartial = true;
  }
}

/**
 * Context estimate for sessions that render no status line (SDK / headless
 * agents, desktop app, T3 Code): the prompt footprint of the most recent API
 * call is input + cache reads + cache writes of the last assistant message.
 *
 * The window size comes from elsewhere in the transcript (see apply(): the
 * model attachment, cost-state and `/context` output). Assistant lines carry
 * the model id without its "[1m]" suffix, so for transcripts with none of
 * those records the fallback is inferWindow(), which is 200k for most models,
 * unless the prompt itself is beyond 200k, which proves the larger window.
 */
function applyContext(s: AgentDerived, model: unknown, usage: unknown, entrypoint: unknown): void {
  if (!usage || typeof usage !== "object") return;
  if (model === "<synthetic>") return; // locally generated message, no API call behind it
  const u = usage as Record<string, unknown>;
  const prompt = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
  if (prompt <= 0) return;

  s.contextTokens = prompt;
  if (inferWindow(model, entrypoint) === WINDOW_1M || prompt > (s.contextWindow ?? WINDOW_DEFAULT)) {
    s.contextWindow = WINDOW_1M;
  }
  refreshContextPct(s);
}

function setContextWindow(s: AgentDerived, window: number): void {
  s.contextWindow = window;
  refreshContextPct(s);
}

function refreshContextPct(s: AgentDerived): void {
  if (s.contextTokens === undefined) return;
  const window = s.contextWindow ?? WINDOW_DEFAULT;
  s.contextPct = Math.min(100, Math.round((s.contextTokens / window) * 100));
}

function activityFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i];
    if (!b || typeof b !== "object") continue;
    const block = b as Record<string, unknown>;
    if (block.type === "tool_use") return `running ${typeof block.name === "string" ? block.name : "tool"}`;
    if (block.type === "text") return "writing";
    if (block.type === "thinking") return "thinking";
  }
  return undefined;
}

/** The entry's own timestamp — falls back to "now" only for live appends. */
function entryTs(e: Record<string, unknown>): number {
  if (typeof e.timestamp === "string") {
    const t = Date.parse(e.timestamp);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function str(obj: Record<string, unknown>, key: string, set: (v: string) => void): void {
  const v = obj[key];
  if (typeof v === "string" && v.length > 0) set(v);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
