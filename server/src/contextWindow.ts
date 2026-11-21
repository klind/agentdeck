/**
 * Which context window a session runs with. Assistant lines in a transcript
 * carry the model id without its "[1m]" suffix, so the window is inferred from
 * other evidence, most specific to the session first:
 *
 *   1. transcript — the `model` attachment written at session start carries
 *      the resolved id ("claude-opus-5-5[1m]"), whether the 1M model came from
 *      --model or from settings.json.
 *   2. --model    — the flag the session was launched with (a background job's
 *      respawnFlags). It pins the model, so settings can't change it.
 *   3. settings   — the host's ~/.claude/settings.json "model", the default for
 *      sessions launched without --model. A running session picks up a change
 *      to it, so it also covers sessions started before the change.
 *
 * A prompt above 200k always proves the 1M window, whatever the hints say.
 */
export const WINDOW_DEFAULT = 200_000;
export const WINDOW_1M = 1_000_000;

export type WindowSource = "transcript" | "--model" | "settings" | "prompt" | "default";

/**
 * Window size implied by a model id and the session's entrypoint. The "[1m]"
 * suffix is not the only sign of a 1M window: the desktop app records plain
 * ids ("claude-opus-5-5") while running every model at 1M, and Fable models
 * are 1M with no suffix on any entrypoint.
 */
export function inferWindow(modelId: unknown, entrypoint?: unknown): number {
  if (entrypoint === "claude-desktop") return WINDOW_1M;
  if (typeof modelId === "string" && (modelId.includes("[1m]") || /fable/i.test(modelId))) return WINDOW_1M;
  return WINDOW_DEFAULT;
}

export interface WindowHints {
  /** last prompt footprint: input + cache read + cache creation tokens */
  prompt: number;
  /** model id from the transcript's `model` attachment */
  transcriptModel?: string;
  /** value of the session's --model flag, if it was started with one */
  startModel?: string;
  /** host default model from settings.json */
  hostModel?: string;
}

export function windowFor(h: WindowHints): { window: number; source: WindowSource } {
  const pick = (): { window: number; source: WindowSource } => {
    if (inferWindow(h.transcriptModel) === WINDOW_1M) return { window: WINDOW_1M, source: "transcript" };
    if (h.startModel) return { window: inferWindow(h.startModel), source: "--model" };
    if (inferWindow(h.hostModel) === WINDOW_1M) return { window: WINDOW_1M, source: "settings" };
    if (h.transcriptModel) return { window: WINDOW_DEFAULT, source: "transcript" };
    if (h.hostModel) return { window: WINDOW_DEFAULT, source: "settings" };
    return { window: WINDOW_DEFAULT, source: "default" };
  };
  const w = pick();
  if (w.window < WINDOW_1M && h.prompt > WINDOW_DEFAULT) return { window: WINDOW_1M, source: "prompt" };
  return w;
}

/** The --model value from a CLI argument list ("--model x" or "--model=x"). */
export function modelFlag(args: unknown): string | undefined {
  if (!Array.isArray(args)) return undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--model" && typeof args[i + 1] === "string") return args[i + 1] as string;
    if (typeof a === "string" && a.startsWith("--model=")) return a.slice("--model=".length);
  }
  return undefined;
}
