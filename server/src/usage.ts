import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { getRemoteUsage, type RemoteUsage } from "./remote.js";

/**
 * Account-level rate-limit usage (the /usage screen) for the global header.
 * Local and Studio run the SAME account, so one set of quota bars covers the
 * whole fleet. Token comes from the local macOS Keychain (Claude Code stores
 * credentials there), falling back to ~/.claude/.credentials.json, and as a
 * last resort the Studio's own endpoint fetch (token never leaves the box).
 */
async function getLocalToken(): Promise<string | undefined> {
  const fromKeychain = await new Promise<string>((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 5_000 },
      (err, stdout) => resolve(err ? "" : stdout.trim()),
    );
  });
  let raw = fromKeychain;
  if (!raw) {
    try {
      raw = fs.readFileSync(path.join(os.homedir(), ".claude", ".credentials.json"), "utf8");
    } catch {
      return undefined;
    }
  }
  try {
    const creds = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } };
    return creds.claudeAiOauth?.accessToken;
  } catch {
    return undefined;
  }
}

let cache: { ts: number; data: RemoteUsage | undefined } | undefined;
const TTL_MS = 60_000;

async function getAccountUsage(): Promise<RemoteUsage | undefined> {
  if (cache && Date.now() - cache.ts < TTL_MS) return cache.data;

  let data: RemoteUsage | undefined;
  const token = await getLocalToken();
  if (token) {
    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const raw = (await res.json()) as Record<string, { utilization?: number; resets_at?: string } | null>;
        const win = (k: string) => {
          const w = raw[k];
          if (!w || typeof w.utilization !== "number") return undefined;
          return { pct: w.utilization, resetsAt: w.resets_at ?? undefined };
        };
        data = {
          session: win("five_hour"),
          week: win("seven_day"),
          weekSonnet: win("seven_day_sonnet"),
          weekOpus: win("seven_day_opus"),
        };
      }
    } catch {
      // fall through to the Studio path
    }
  }
  if (!data) data = await getRemoteUsage(); // same account, fetched on the Studio

  cache = { ts: Date.now(), data };
  return data;
}

export function registerUsageRoutes(app: Express): void {
  app.get("/account/usage", async (_req: Request, res: Response) => {
    res.json((await getAccountUsage()) ?? {});
  });
}
