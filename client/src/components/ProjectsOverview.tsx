import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo } from "../types";

const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:4000";
const REFRESH_MS = 2 * 60_000;

interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  main: boolean;
  prunable: boolean;
  locked: boolean;
  changes?: number;
}

interface BranchInfo {
  name: string;
  upstream?: string;
  ahead: number;
  behind: number;
  gone: boolean;
  lastCommitAt: number;
  subject: string;
  merged: boolean;
  worktree?: string;
  sha: string;
  pr?: { number: number; state: "OPEN" | "CLOSED" | "MERGED"; url: string; headMatches: boolean; mergedAt?: number };
  /** merged into the default branch, or its PR was merged on GitHub with exactly this tip */
  done: boolean;
  /** commits not yet in the default branch (after a merged PR: only the newer ones) */
  notInMain: number;
  /** other branches that already contain all of this branch's unmerged commits */
  alsoIn: string[];
}

interface RepoInfo {
  root: string;
  name: string;
  defaultBranch?: string;
  lastSessionAt: number;
  worktrees: WorktreeInfo[];
  branches: BranchInfo[];
  error?: string;
}

const HOME_RE = /^\/Users\/[^/]+/;
const tildify = (p: string) => p.replace(HOME_RE, "~");

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
}

/** Worktree path shown relative to the repo when it lives inside it, else from home. */
function wtLabel(wt: WorktreeInfo, root: string): string {
  if (wt.main) return tildify(wt.path);
  if (wt.path.startsWith(root + "/")) return wt.path.slice(root.length + 1);
  return tildify(wt.path);
}

const mono = { fontFamily: "var(--font-mono)" } as const;

/** Running Claude sessions keyed by the worktree folder they work in. */
type ActiveSessions = Map<string, string[]>;

/** The worktree a folder belongs to: the deepest worktree path that contains it. */
function worktreeOf(cwd: string, repos: RepoInfo[]): string | undefined {
  let best: string | undefined;
  for (const r of repos) {
    for (const w of r.worktrees) {
      if ((cwd === w.path || cwd.startsWith(w.path + "/")) && (!best || w.path.length > best.length)) best = w.path;
    }
  }
  return best;
}

function activeSessions(agents: AgentInfo[], repos: RepoInfo[]): ActiveSessions {
  const out: ActiveSessions = new Map();
  for (const a of agents) {
    // subagents share their parent's folder; counting the session once is enough
    if (a.stale || a.parentId) continue;
    const cwd = a.cwd ?? a.derived?.cwd;
    if (!cwd) continue;
    const wt = worktreeOf(cwd, repos);
    if (!wt) continue;
    const name = (a.derived?.title ?? a.label ?? a.id.slice(0, 8)).replace(/^└\s*/, "");
    out.set(wt, [...(out.get(wt) ?? []), name]);
  }
  return out;
}

const sessionsTip = (names: string[]) =>
  `Running Claude session${names.length === 1 ? "" : "s"}: ${names.join(", ")}`;

function RepoSummaryPills({ repo, active }: { repo: RepoInfo; active: ActiveSessions }) {
  const activeNames = repo.worktrees.flatMap((w) => active.get(w.path) ?? []);
  const extra = repo.worktrees.filter((w) => !w.main).length;
  const dirty = repo.worktrees.filter((w) => (w.changes ?? 0) > 0).length;
  const prunable = repo.worktrees.filter((w) => w.prunable).length;
  const merged = repo.branches.filter((b) => b.done).length;
  const gone = repo.branches.filter((b) => b.gone).length;
  const unpushed = repo.branches.filter((b) => b.ahead > 0 || (!b.upstream && !b.done)).length;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {activeNames.length > 0 && (
        <span className="pill pill-neutral" title={sessionsTip(activeNames)}>
          {activeNames.length} Claude
        </span>
      )}
      <span className="pill pill-neutral">
        {repo.branches.length} branch{repo.branches.length === 1 ? "" : "es"}
      </span>
      {extra > 0 && (
        <span className="pill pill-neutral" title="worktrees besides the repo's own folder">
          {extra} worktree{extra === 1 ? "" : "s"}
        </span>
      )}
      {dirty > 0 && (
        <span className="pill pill-neutral" title="worktrees with uncommitted or untracked files">
          {dirty} uncommitted
        </span>
      )}
      {unpushed > 0 && (
        <span className="pill pill-neutral" title="branches with commits not on their remote, or never pushed">
          {unpushed} unpushed
        </span>
      )}
      {merged > 0 && (
        <span className="pill pill-neutral" title={`merged into ${repo.defaultBranch}, or merged as a pull request on GitHub: safe to delete`}>
          {merged} merged
        </span>
      )}
      {gone > 0 && (
        <span className="pill pill-neutral" title="the remote branch was deleted, usually after a PR merge">
          {gone} remote gone
        </span>
      )}
      {prunable > 0 && (
        <span className="pill pill-neutral" title="the worktree folder no longer exists; `git worktree prune` removes the entry">
          {prunable} prunable
        </span>
      )}
      {repo.error && <span className="pill pill-neutral" title={repo.error}>git error</span>}
    </span>
  );
}

function SyncCell({ b }: { b: BranchInfo }) {
  if (b.gone) return <span className="text-[var(--accent)]">remote gone</span>;
  if (!b.upstream) return <span className="text-[var(--text-3)]">local only</span>;
  if (b.ahead === 0 && b.behind === 0) return <span className="text-[var(--ok)]">in sync</span>;
  return (
    <span className="flex gap-2">
      {b.ahead > 0 && <span className="text-[var(--info)]">↑{b.ahead}</span>}
      {b.behind > 0 && <span className="text-[var(--warn)]">↓{b.behind}</span>}
    </span>
  );
}

type ActionState =
  | { step: "idle" }
  | { step: "confirm"; force: boolean }
  | { step: "busy" }
  | { step: "error"; message: string; canForce: boolean };

interface ActionResult {
  repo?: RepoInfo;
  error?: string;
  /** git refused, and the forced variant would go through */
  canForce?: boolean;
}

const smallBtn = "btn btn-outline !h-[22px] !px-2.5 !text-[10px]";
/** Fixed width shared by the action buttons and status tags in the last column, so they line up. */
const actionWidth = "!w-[88px]";
/** A tag the same size and shape as the action buttons, tinted like a pill. */
const actionTag = `pill ${actionWidth} !h-[22px] !justify-center !rounded-[8px] !px-2.5 !text-[10px] !font-semibold uppercase tracking-[0.04em]`;

/**
 * Opens a new Claude Code session in the desktop app with this folder chosen. The
 * message box is pre-filled with what is unfinished; nothing is sent until you press Enter.
 */
function ClaudeLink({ folder, prompt }: { folder: string; prompt?: string }) {
  const params = new URLSearchParams({ folder });
  if (prompt) params.set("q", prompt);
  return (
    <a
      href={`claude://code/new?${params.toString()}`}
      className={`${smallBtn} !no-underline`}
      title={`Start a Claude Code session in ${tildify(folder)}`}
    >
      Claude
    </a>
  );
}

/** First message for a session on unfinished work, or nothing when there is nothing open. */
function unfinishedPrompt(repo: RepoInfo, branch: string | undefined, notInMain: number, changes: number): string | undefined {
  const facts = [
    notInMain > 0 ? `${plural(notInMain, "commit")} not in ${repo.defaultBranch}` : "",
    changes > 0 ? `${plural(changes, "uncommitted file")}` : "",
  ].filter(Boolean);
  if (facts.length === 0) return undefined;
  const what = branch ? `Branch ${branch}` : "This folder";
  return `${what} has ${facts.join(" and ")}. Help me finish it: commit, push and open a pull request.`;
}

/** Scroll to the table row tagged with this target (or the fallback) and flash it. */
function flashRow(target: string, fallback = target) {
  const els = [...document.querySelectorAll<HTMLElement>("[data-target]")];
  const el = els.find((e) => e.dataset.target === target) ?? els.find((e) => e.dataset.target === fallback);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("row-flash");
  void el.offsetWidth; // restart the animation when the same row is clicked again
  el.classList.add("row-flash");
  el.addEventListener("animationend", () => el.classList.remove("row-flash"), { once: true });
}

async function postAction(url: string, body: object): Promise<ActionResult> {
  try {
    const r = await fetch(`${API}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = (await r.json()) as { repo?: RepoInfo; error?: string; notMerged?: boolean; dirty?: boolean };
    if (!r.ok || !d.repo) return { error: d.error ?? "The action failed.", canForce: Boolean(d.notMerged || d.dirty) };
    return { repo: d.repo };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * A button that asks Yes/No in place before running. When git refuses the
 * safe variant, it shows why and offers the forced one behind a second confirm.
 */
function ConfirmAction({
  label,
  verb,
  title,
  forceLabel,
  run,
  onDone,
}: {
  label: string;
  /** shown while running, e.g. "deleting" */
  verb: string;
  title: string;
  /** e.g. "Force delete"; omit when there is no forced variant */
  forceLabel?: string;
  run: (force: boolean) => Promise<ActionResult>;
  onDone: (repo: RepoInfo) => void;
}) {
  const [state, setState] = useState<ActionState>({ step: "idle" });

  const go = async (force: boolean) => {
    setState({ step: "busy" });
    const res = await run(force);
    if (res.repo) {
      setState({ step: "idle" });
      onDone(res.repo);
    } else {
      setState({
        step: "error",
        message: res.error ?? "The action failed.",
        canForce: Boolean(res.canForce && forceLabel),
      });
    }
  };

  switch (state.step) {
    case "idle":
      return (
        <button className={`${smallBtn} ${actionWidth}`} title={title} onClick={() => setState({ step: "confirm", force: false })}>
          {label}
        </button>
      );
    case "confirm":
      return (
        <span className="flex items-center justify-end gap-1.5 whitespace-nowrap">
          <span className={`text-[11px] ${state.force ? "text-[var(--danger)]" : "text-[var(--text-2)]"}`}>
            {state.force ? `${forceLabel}?` : `${label}?`}
          </span>
          <button className={smallBtn} onClick={() => void go(state.force)}>
            Yes
          </button>
          <button className={smallBtn} onClick={() => setState({ step: "idle" })}>
            No
          </button>
        </span>
      );
    case "busy":
      return <span className="text-[11px] text-[var(--text-3)]">{verb}…</span>;
    case "error":
      return (
        <span className="flex w-56 min-w-0 flex-col items-end gap-1 py-0.5">
          <span className="text-right text-[11px] leading-snug text-[var(--danger)] [overflow-wrap:anywhere]">{state.message}</span>
          <span className="flex gap-1.5">
            {state.canForce && (
              <button className={smallBtn} onClick={() => setState({ step: "confirm", force: true })}>
                {forceLabel}
              </button>
            )}
            <button className={smallBtn} onClick={() => setState({ step: "idle" })}>
              Cancel
            </button>
          </span>
        </span>
      );
  }
}

function BranchAction({
  repo,
  branch,
  onDone,
}: {
  repo: RepoInfo;
  branch: BranchInfo;
  onDone: (repo: RepoInfo) => void;
}) {
  if (branch.name === repo.defaultBranch) return null;
  const wt = branch.worktree ? repo.worktrees.find((w) => w.path === branch.worktree) : undefined;
  if (wt) {
    const title = wt.prunable
      ? "Its worktree folder is gone. Prune the worktree first, then the branch can be deleted."
      : wt.main
        ? `The project folder ${tildify(wt.path)} is on this branch. Switch the folder to another branch before deleting it.`
        : `Checked out in ${tildify(wt.path)}. Remove that worktree first.`;
    const label = wt.prunable ? "prune first" : wt.main ? "current" : "in worktree";
    const cls = `${actionTag} ${wt.prunable ? "pill-warn" : "pill-neutral"}`;
    // the worktree table only shows when there are worktrees besides the project folder
    if (!repo.worktrees.some((w) => !w.main)) {
      return (
        <span className={cls} style={{ fontFamily: "var(--font-body)" }} title={title}>
          {label}
        </span>
      );
    }
    return (
      <button
        className={`${cls} cursor-pointer hover:brightness-125`}
        style={{ fontFamily: "var(--font-body)" }}
        title={`${title} Click to show the worktree.`}
        onClick={() => flashRow(`${repo.root}|wt|${wt.path}`)}
      >
        {label}
      </button>
    );
  }
  return (
    <ConfirmAction
      label="Delete"
      verb="deleting"
      forceLabel="Force delete"
      title={
        branch.done
          ? "Delete the local branch (already merged)"
          : "Delete the local branch. git refuses if it has unmerged commits."
      }
      run={async (force) => {
        const res = await postAction("/repos/branches/delete", { root: repo.root, branch: branch.name, force });
        if (res.canForce) res.error = "Has commits that are not merged. Force delete loses them.";
        return res;
      }}
      onDone={onDone}
    />
  );
}

function WorktreeAction({
  repo,
  wt,
  sessions,
  onDone,
}: {
  repo: RepoInfo;
  wt: WorktreeInfo;
  sessions?: string[];
  onDone: (repo: RepoInfo) => void;
}) {
  if (wt.main) return null;
  if (sessions?.length) {
    return (
      <span
        className={`${actionTag} pill-info`}
        style={{ fontFamily: "var(--font-body)" }}
        title={`${sessionsTip(sessions)}. Stop it before removing this worktree.`}
      >
        {sessions.length} Claude
      </span>
    );
  }
  if (wt.locked) {
    return (
      <span
        className={`${actionTag} pill-neutral`}
        style={{ fontFamily: "var(--font-body)" }}
        title={`git worktree unlock ${wt.path}`}
      >
        locked
      </span>
    );
  }
  if (wt.prunable) {
    return (
      <ConfirmAction
        label="Prune"
        verb="pruning"
        title="Clear git's record of worktree folders that no longer exist in this repo. No files are touched."
        run={() => postAction("/repos/worktrees/prune", { root: repo.root })}
        onDone={onDone}
      />
    );
  }
  return (
    <ConfirmAction
      label="Remove"
      verb="removing"
      forceLabel="Force remove"
      title="Remove the worktree folder through git. The branch is kept. git refuses if there are uncommitted files."
      run={(force) => postAction("/repos/worktrees/remove", { root: repo.root, path: wt.path, force })}
      onDone={onDone}
    />
  );
}

/** Merged state of a branch: locally merged, or what its GitHub pull request says. */
function MergeStatus({ b }: { b: BranchInfo }) {
  if (b.merged) return <span className="pill pill-ok">merged</span>;
  if (!b.pr) return null;
  const { number, state, url, headMatches } = b.pr;
  const [cls, text, tip] =
    state === "MERGED"
      ? headMatches
        ? ["pill-ok", "PR merged", `Pull request #${number} was merged on GitHub with this exact commit.`]
        : [
            "pill-warn",
            "newer than PR",
            `Pull request #${number} was merged, but this branch has commits made after it. Check them before deleting.`,
          ]
      : state === "OPEN"
        ? ["pill-info", "PR open", `Pull request #${number} is still open.`]
        : ["pill-neutral", "PR closed", `Pull request #${number} was closed without merging.`];
  return (
    <a href={url} target="_blank" rel="noreferrer" className={`pill ${cls} hover:underline`} title={tip}>
      {text}
    </a>
  );
}

/**
 * Finished branches that can go in one step: merged (locally or as a PR),
 * not the default branch, and not sitting in a worktree with uncommitted
 * files, a lock or a running Claude session.
 */
function cleanupCandidates(repo: RepoInfo, active: ActiveSessions): BranchInfo[] {
  return repo.branches.filter((b) => {
    if (!b.done || b.name === repo.defaultBranch) return false;
    if (!b.worktree) return true;
    const wt = repo.worktrees.find((w) => w.path === b.worktree);
    if (!wt || wt.main || wt.locked || active.has(wt.path)) return false;
    return wt.prunable || wt.changes === 0;
  });
}

type CleanupState =
  | { step: "idle" }
  | { step: "confirm" }
  | { step: "busy" }
  | { step: "done"; removed: number; failed: { branch: string; error?: string }[] }
  | { step: "error"; message: string };

function CleanupBar({
  repo,
  active,
  onDone,
}: {
  repo: RepoInfo;
  active: ActiveSessions;
  onDone: (repo: RepoInfo) => void;
}) {
  const [state, setState] = useState<CleanupState>({ step: "idle" });
  const candidates = cleanupCandidates(repo, active);
  if (candidates.length === 0 && (state.step === "idle" || state.step === "confirm")) return null;

  const withWorktree = candidates.filter((b) => b.worktree).length;
  const run = async () => {
    setState({ step: "busy" });
    try {
      const r = await fetch(`${API}/repos/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: repo.root, branches: candidates.map((b) => b.name) }),
      });
      const d = (await r.json()) as {
        repo?: RepoInfo;
        results?: { branch: string; ok: boolean; error?: string }[];
        error?: string;
      };
      if (!r.ok || !d.repo || !d.results) throw new Error(d.error ?? "Cleanup failed.");
      setState({
        step: "done",
        removed: d.results.filter((x) => x.ok).length,
        failed: d.results.filter((x) => !x.ok),
      });
      onDone(d.repo);
    } catch (e) {
      setState({ step: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div className="rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-xs">
      {state.step === "idle" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[var(--text-2)]">
            {candidates.length} finished branch{candidates.length === 1 ? "" : "es"} can be cleaned up
            {withWorktree > 0 && ` (${withWorktree} with a worktree)`}.
          </span>
          <button className={smallBtn} onClick={() => setState({ step: "confirm" })}>
            Clean up
          </button>
        </div>
      )}
      {state.step === "confirm" && (
        <div className="grid gap-2">
          <span className="text-[var(--text-1)]">
            Remove these worktrees and delete these branches? Branches are merged, so no work is lost. GitHub is not
            touched.
          </span>
          <ul className="grid gap-0.5 text-[var(--text-2)]" style={mono}>
            {candidates.map((b) => (
              <li key={b.name}>
                {b.name}
                {b.worktree && <span className="text-[var(--text-3)]"> + worktree {wtLabel({ path: b.worktree, main: false } as WorktreeInfo, repo.root)}</span>}
              </li>
            ))}
          </ul>
          <span className="flex gap-1.5">
            <button className={smallBtn} onClick={() => void run()}>
              Yes, clean up
            </button>
            <button className={smallBtn} onClick={() => setState({ step: "idle" })}>
              No
            </button>
          </span>
        </div>
      )}
      {state.step === "busy" && <span className="text-[var(--text-3)]">cleaning up…</span>}
      {state.step === "done" && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <span className="grid gap-0.5">
            <span className="text-[var(--ok)]">
              Cleaned up {state.removed} branch{state.removed === 1 ? "" : "es"}.
            </span>
            {state.failed.map((f) => (
              <span key={f.branch} className="text-[var(--danger)]">
                Skipped {f.branch}: {f.error}
              </span>
            ))}
          </span>
          <button className={smallBtn} onClick={() => setState({ step: "idle" })}>
            OK
          </button>
        </div>
      )}
      {state.step === "error" && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--danger)]">{state.message}</span>
          <button className={smallBtn} onClick={() => setState({ step: "idle" })}>
            OK
          </button>
        </div>
      )}
    </div>
  );
}

function RepoDetail({
  repo,
  active,
  onRepoUpdated,
}: {
  repo: RepoInfo;
  active: ActiveSessions;
  onRepoUpdated: (repo: RepoInfo) => void;
}) {
  return (
    <div className="grid gap-4 px-4 pb-4 pt-1">
      <CleanupBar repo={repo} active={active} onDone={onRepoUpdated} />
      {repo.worktrees.some((w) => !w.main) && (
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-[color-mix(in_srgb,var(--text-1)_9%,var(--surface))]">
              <th className="th !text-[11px] !text-[var(--text-1)] py-1.5 pl-2 pr-3 text-left">Worktree</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Branch</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Changes</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Head</th>
              <th className="py-1.5 pl-3 pr-2" />
            </tr>
          </thead>
          <tbody>
            {repo.worktrees.map((w) => (
              <tr key={w.path} data-target={`${repo.root}|wt|${w.path}`} className="border-t border-[var(--line)]">
                <td className="max-w-[28rem] truncate py-1.5 pl-2 pr-3 text-[var(--text-1)]" style={mono} title={w.path}>
                  {wtLabel(w, repo.root)}
                  {active.has(w.path) && (
                    <span className="pill pill-info ml-2" title={sessionsTip(active.get(w.path)!)}>
                      {active.get(w.path)!.length} Claude
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 text-[var(--text-1)]" style={mono}>
                  {w.detached ? <span className="text-[var(--text-3)]">detached</span> : w.branch}
                </td>
                <td className="px-3 py-1.5" style={mono}>
                  {w.prunable ? (
                    <span
                      className="pill pill-danger"
                      title="the folder is gone; `git worktree prune` removes the leftover entry"
                    >
                      folder missing
                    </span>
                  ) : w.changes === undefined ? (
                    <span className="text-[var(--text-3)]">-</span>
                  ) : w.changes === 0 ? (
                    <span className="text-[var(--ok)]">clean</span>
                  ) : (
                    <span className="text-[var(--warn)]">
                      {w.changes} file{w.changes === 1 ? "" : "s"}
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5 text-[var(--text-1)]" style={mono}>
                  {w.head}
                  {w.locked && <span className="pill pill-neutral ml-2">locked</span>}
                </td>
                <td className="py-1 pl-3 pr-2 text-right">
                  <span className="inline-flex items-center justify-end gap-1.5">
                    {!w.prunable && (
                      <ClaudeLink
                        folder={w.path}
                        prompt={unfinishedPrompt(
                          repo,
                          w.branch,
                          repo.branches.find((b) => b.name === w.branch)?.notInMain ?? 0,
                          w.changes ?? 0,
                        )}
                      />
                    )}
                    <WorktreeAction key={w.path} repo={repo} wt={w} sessions={active.get(w.path)} onDone={onRepoUpdated} />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-[color-mix(in_srgb,var(--text-1)_9%,var(--surface))]">
              <th className="th !text-[11px] !text-[var(--text-1)] py-1.5 pl-2 pr-3 text-left">Branch</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Status</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Remote</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Last commit</th>
              <th className="th !text-[11px] !text-[var(--text-1)] px-3 py-1.5 text-left">Message</th>
              <th className="py-1.5 pl-3 pr-2" />
            </tr>
          </thead>
          <tbody>
            {[...repo.branches]
              // default branch first, the rest stay newest commit first
              .sort((x, y) => Number(y.name === repo.defaultBranch) - Number(x.name === repo.defaultBranch))
              .map((b) => (
              <tr key={b.name} data-target={`${repo.root}|br|${b.name}`} className="border-t border-[var(--line)]">
                <td className="max-w-[16rem] whitespace-nowrap py-1.5 pl-2 pr-3 text-[var(--text-1)]" style={mono}>
                  <div className="truncate" title={b.name}>
                    {b.name}
                    {b.name === repo.defaultBranch && <span className="pill pill-neutral ml-2">default</span>}
                  </div>
                  {(() => {
                    const wt = b.worktree ? repo.worktrees.find((w) => w.path === b.worktree) : undefined;
                    return wt && !wt.main ? (
                      <div className="truncate text-[11px]" title={wt.path}>
                        in {wtLabel(wt, repo.root)}
                      </div>
                    ) : null;
                  })()}
                </td>
                <td className="whitespace-nowrap px-3 py-1.5">
                  <span className="flex gap-1.5">
                    {b.worktree && active.has(b.worktree) && (
                      <span className="pill pill-info" title={sessionsTip(active.get(b.worktree)!)}>
                        {active.get(b.worktree)!.length} Claude
                      </span>
                    )}
                    <MergeStatus b={b} />
                    {b.notInMain > 0 && (
                      <span
                        className={`pill ${b.pr?.state === "OPEN" ? "pill-info" : "pill-warn"}`}
                        title={`${b.notInMain} commit${b.notInMain === 1 ? "" : "s"} on this branch ${b.notInMain === 1 ? "is" : "are"} not in ${repo.defaultBranch} yet${b.pr?.state === "OPEN" ? " (its pull request is open)" : ", and no open pull request will bring them there"}.`}
                      >
                        +{b.notInMain} not in {repo.defaultBranch}
                      </span>
                    )}
                    {b.worktree && (
                      <span className="pill pill-accent" title={b.worktree}>
                        checked out
                      </span>
                    )}
                  </span>
                </td>
                <td className="whitespace-nowrap px-3 py-1.5" style={mono}>
                  <SyncCell b={b} />
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 text-[var(--text-1)]">{ago(b.lastCommitAt)}</td>
                <td className="w-full max-w-0 truncate px-3 py-1.5 text-[var(--text-1)]" title={b.subject}>
                  {b.subject}
                </td>
                <td className="py-1 pl-3 pr-2 text-right">
                  <span className="inline-flex items-center justify-end gap-1.5">
                    {(() => {
                      const wt = b.worktree ? repo.worktrees.find((w) => w.path === b.worktree) : undefined;
                      return wt && !wt.prunable ? (
                        <ClaudeLink folder={wt.path} prompt={unfinishedPrompt(repo, b.name, b.notInMain, wt.changes ?? 0)} />
                      ) : null;
                    })()}
                    <BranchAction repo={repo} branch={b} onDone={onRepoUpdated} />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const DAY_MS = 24 * 60 * 60_000;
/** Unfinished work untouched this long, with no Claude session on it, looks forgotten. */
const FORGOTTEN_AFTER_MS = 2 * DAY_MS;
/** Unmerged branches untouched this long are listed apart, as old work. */
const OLD_AFTER_MS = 14 * DAY_MS;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One row of the Needs attention table: a branch, a worktree, or both. */
interface AttentionRow {
  /** stable id, used to notify only about rows that are new */
  key: string;
  repo: RepoInfo;
  kind: "forgotten" | "uncommitted" | "unmerged" | "old";
  branch?: BranchInfo;
  /** label of the detached commit when no branch is checked out */
  detachedAt?: string;
  worktree?: WorktreeInfo;
  /** uncommitted files in the worktree; 0 when there are none or someone is working there */
  uncommitted: number;
}

/**
 * Work at risk of being lost or left out: commits that aren't in the default
 * branch with no open pull request to bring them there, and worktrees with
 * uncommitted files nobody is working on. Branches with an open PR are in
 * flight and left alone. A branch and its worktree share one row.
 */
function attentionFor(repos: RepoInfo[], active: ActiveSessions): AttentionRow[] {
  const now = Date.now();
  const rows: AttentionRow[] = [];
  for (const repo of repos) {
    const covered = new Set<string>();
    for (const b of repo.branches) {
      if (b.notInMain === 0 || b.pr?.state === "OPEN") continue;
      const worktree = b.worktree ? repo.worktrees.find((w) => w.path === b.worktree) : undefined;
      const inUse = worktree ? active.has(worktree.path) : false;
      const age = now - b.lastCommitAt;
      const uncommitted = worktree && !inUse ? (worktree.changes ?? 0) : 0;
      if (worktree) covered.add(worktree.path);
      rows.push({
        key: `${repo.root}|${b.name}`,
        repo,
        kind:
          age > OLD_AFTER_MS && !worktree
            ? "old"
            : age > FORGOTTEN_AFTER_MS && !inUse
              ? "forgotten"
              : "unmerged",
        branch: b,
        worktree,
        uncommitted,
      });
    }
    for (const w of repo.worktrees) {
      if (covered.has(w.path) || !w.changes || active.has(w.path)) continue;
      const branch = repo.branches.find((b) => b.name === w.branch);
      if (branch && now - branch.lastCommitAt <= FORGOTTEN_AFTER_MS) continue;
      rows.push({
        key: `${repo.root}|${w.path}`,
        repo,
        kind: "uncommitted",
        branch,
        detachedAt: w.detached ? w.head : undefined,
        worktree: w,
        uncommitted: w.changes,
      });
    }
  }
  const rank = { forgotten: 0, old: 0, uncommitted: 1, unmerged: 2 } as const;
  rows.sort(
    (a, b) => rank[a.kind] - rank[b.kind] || (b.branch?.lastCommitAt ?? 0) - (a.branch?.lastCommitAt ?? 0),
  );
  return rows;
}

const KIND_LABEL: Record<AttentionRow["kind"], [string, string, string]> = {
  forgotten: ["pill-danger", "forgotten?", "Commits not in main, no open PR, and nothing done for 2+ days with no Claude session on it."],
  uncommitted: ["pill-warn", "uncommitted", "Uncommitted files in a worktree nobody is working in, and no commit for 2+ days."],
  unmerged: ["pill-info", "not merged", "Recent commits not in main, and no open PR yet."],
  old: ["pill-danger", "forgotten?", "Commits not in main, no open PR, and nothing done for 14+ days."],
};

const thCls = "th !text-[11px] !text-[var(--text-1)] px-2 py-1.5 text-left whitespace-nowrap";
const tdCls = "whitespace-nowrap px-2 py-1.5 text-[var(--text-1)]";

function PrCell({ b }: { b?: BranchInfo }) {
  if (!b?.pr) return <span>none</span>;
  const text = b.pr.state === "CLOSED" ? "closed" : b.pr.state === "MERGED" ? "merged" : "open";
  const tip = b.pr.state === "MERGED" ? "merged, but the branch has newer commits than the PR" : undefined;
  return (
    <a title={tip} href={b.pr.url} target="_blank" rel="noreferrer" className="hover:underline" onClick={(e) => e.stopPropagation()}>
      #{b.pr.number} {text}
    </a>
  );
}

function AttentionTable({ rows, onSelect }: { rows: AttentionRow[]; onSelect: (row: AttentionRow) => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr className="bg-[color-mix(in_srgb,var(--text-1)_9%,var(--surface))]">
            <th className={`${thCls} pl-2`}>Status</th>
            <th className={thCls}>Project</th>
            <th className={thCls}>Branch</th>
            <th className={thCls} title="commits not in the default branch, and uncommitted files">
              Not in main
            </th>
            <th className={thCls}>PR</th>
            <th className={thCls}>Last commit</th>
            <th className={`${thCls} pr-2`} title="other branches that already contain this work">
              Also on
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const [cls, label, tip] = KIND_LABEL[r.kind];
            const b = r.branch;
            const work = [
              b && b.notInMain > 0 ? plural(b.notInMain, "commit") : "",
              r.uncommitted > 0 ? `${r.uncommitted} uncommitted` : "",
            ].filter(Boolean);
            const pushed = b && b.upstream && !b.gone && b.ahead === 0;
            const folder = r.worktree && r.worktree.path !== r.repo.root ? wtLabel(r.worktree, r.repo.root) : undefined;
            return (
              <tr
                key={r.key}
                onClick={() => onSelect(r)}
                title={`show in ${r.repo.name}`}
                className="cursor-pointer border-t border-[var(--line)] align-top hover:bg-[var(--row-hover)]"
              >
                <td className={`${tdCls} pl-2`}>
                  <span className={`pill ${cls}`} title={tip}>
                    {label}
                  </span>
                </td>
                <td className={`${tdCls} max-w-[9rem] truncate`} title={r.repo.name}>
                  {r.repo.name}
                </td>
                <td className={`${tdCls} max-w-[13rem]`} style={mono}>
                  <div className="truncate" title={b?.name}>
                    {b?.name ?? (r.detachedAt ? `detached ${r.detachedAt}` : "-")}
                  </div>
                  {folder && folder !== b?.name && (
                    <div className="truncate text-[11px]" title={r.worktree?.path}>
                      {folder}
                    </div>
                  )}
                </td>
                <td className={tdCls}>{work.length ? work.join(", ") : "-"}</td>
                <td className={tdCls}>
                  {b?.pr ? <PrCell b={b} /> : b ? (pushed ? "none" : "none, not pushed") : "-"}
                </td>
                <td className={tdCls}>{b ? ago(b.lastCommitAt) : "-"}</td>
                <td className={`${tdCls} max-w-[10rem] truncate pr-2`} title={b?.alsoIn.join(", ")}>
                  {!b || b.notInMain === 0 ? "-" : b.alsoIn.length ? b.alsoIn.join(", ") : "nowhere else"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NeedsAttention({ rows, onSelect }: { rows: AttentionRow[]; onSelect: (row: AttentionRow) => void }) {
  const [open, setOpen] = useState(true);
  if (rows.length === 0) return null;
  return (
    <div className="border-b border-[var(--line)] px-4 py-3">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-2 text-left text-sm font-medium text-[var(--text-1)]"
      >
        <span
          aria-hidden
          className="inline-block w-3 text-[var(--text-3)] transition-transform"
          style={{ transform: open ? undefined : "rotate(-90deg)" }}
        >
          ▾
        </span>
        <span className="attention-flash flex items-center gap-2">
          Needs attention
          <span className="pill pill-warn">{rows.length}</span>
        </span>
      </button>
      {open && (
        <div className="mt-2">
          <AttentionTable rows={rows} onSelect={onSelect} />
        </div>
      )}
    </div>
  );
}

/** Desktop notification for each row that newly becomes forgotten or uncommitted. */
function useAttentionNotifications(rows: AttentionRow[] | undefined, enabled: boolean) {
  const seen = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (!rows) return;
    const alerting = rows.filter((r) => r.kind === "forgotten" || r.kind === "uncommitted");
    const prev = seen.current;
    seen.current = new Set(alerting.map((r) => r.key));
    // the first list is the baseline: never notify about what was already there
    if (!prev || !enabled || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    for (const r of alerting) {
      if (prev.has(r.key)) continue;
      const what = r.branch?.name ?? (r.worktree ? wtLabel(r.worktree, r.repo.root) : "");
      const facts = [
        r.branch && r.branch.notInMain > 0 ? `${plural(r.branch.notInMain, "commit")} not in main` : "",
        r.uncommitted > 0 ? `${plural(r.uncommitted, "uncommitted file")}` : "",
      ].filter(Boolean);
      new Notification(`${r.repo.name}: ${r.kind === "forgotten" ? "work possibly forgotten" : "uncommitted files"}`, {
        body: `${what}: ${facts.join(", ")}`,
        tag: r.key,
      });
    }
  }, [rows, enabled]);
}

export function ProjectsOverview({ agents, notify }: { agents: AgentInfo[]; notify: boolean }) {
  const [repos, setRepos] = useState<RepoInfo[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | undefined>(undefined);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("cui-projects-collapsed") === "1");
  const [open, setOpen] = useState<Set<string>>(new Set());

  const load = useCallback((fresh = false) => {
    setLoading(true);
    fetch(`${API}/repos${fresh ? "?fresh=1" : ""}`)
      .then((r) => r.json())
      .then((d: { repos?: RepoInfo[]; ts?: number; error?: string }) => {
        if (d.error || !d.repos) throw new Error(d.error ?? "no data");
        setRepos(d.repos);
        setUpdatedAt(d.ts);
        setError(undefined);
      })
      .catch((e: unknown) => setError(`Could not load projects: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (collapsed) return;
    load();
    const t = setInterval(() => load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [collapsed, load]);

  const active = useMemo(() => activeSessions(agents, repos ?? []), [agents, repos]);
  const attention = useMemo(() => (repos ? attentionFor(repos, active) : undefined), [repos, active]);
  useAttentionNotifications(attention, notify);

  const toggleCollapsed = () =>
    setCollapsed((v) => {
      localStorage.setItem("cui-projects-collapsed", v ? "0" : "1");
      return !v;
    });

  const toggleRepo = (root: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(root)) next.delete(root);
      else next.add(root);
      return next;
    });

  // expand the row's project, then scroll to its branch (or worktree) and flash it
  const showRow = (row: AttentionRow) => {
    setOpen((cur) => new Set(cur).add(row.repo.root));
    const target = row.branch ? `${row.repo.root}|br|${row.branch.name}` : `${row.repo.root}|wt|${row.worktree?.path}`;
    const fallback = row.worktree ? `${row.repo.root}|wt|${row.worktree.path}` : target;
    setTimeout(() => flashRow(target, fallback), 50);
  };

  return (
    <section className="mt-8">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="th">
          <button
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="th flex cursor-pointer select-none items-baseline hover:text-[var(--text-2)]"
            title={collapsed ? "expand projects" : "collapse projects"}
          >
            <span
              aria-hidden
              className="mr-1.5 inline-block w-3 transition-transform"
              style={{ transform: collapsed ? "rotate(-90deg)" : undefined }}
            >
              ▾
            </span>
            Projects
            <span className="ml-2 font-normal normal-case tracking-normal text-[var(--text-3)]">
              branches and worktrees{repos ? ` · ${repos.length} repos` : ""}
            </span>
          </button>
        </h2>
        {!collapsed && (
          <div className="flex items-center gap-3">
            {updatedAt && <span className="text-[11px] text-[var(--text-3)]">updated {ago(updatedAt)}</span>}
            <button className="btn btn-outline" disabled={loading} onClick={() => load(true)}>
              {loading ? "Loading…" : "Refresh"}
            </button>
          </div>
        )}
      </div>

      {!collapsed && (
        <div className="panel">
          {error && <p className="border-b border-[var(--line)] px-4 py-3 text-xs text-[var(--danger)]">{error}</p>}
          {attention && <NeedsAttention rows={attention} onSelect={showRow} />}
          {repos === undefined ? (
            <p className="px-4 py-4 text-xs text-[var(--text-3)]">{loading ? "reading git repos…" : "-"}</p>
          ) : repos.length === 0 ? (
            <p className="px-4 py-4 text-xs text-[var(--text-3)]">
              No git repos found in the folders where Claude sessions have run.
            </p>
          ) : (
            repos.map((repo, i) => {
              const isOpen = open.has(repo.root);
              return (
                <div
                  key={repo.root}
                  className={[
                    i > 0 ? "border-t border-[var(--line)]" : "",
                    // while a project is expanded, the collapsed ones step back until hovered
                    open.size > 0 && !isOpen ? "opacity-40 transition-opacity hover:opacity-100" : "transition-opacity",
                  ].join(" ")}
                >
                  <button
                    onClick={() => toggleRepo(repo.root)}
                    aria-expanded={isOpen}
                    className="flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-left hover:bg-[var(--row-hover)]"
                  >
                    <span className="flex min-w-[14rem] flex-1 items-baseline gap-2">
                      <span
                        aria-hidden
                        className="inline-block w-3 text-[var(--text-3)] transition-transform"
                        style={{ transform: isOpen ? undefined : "rotate(-90deg)" }}
                      >
                        ▾
                      </span>
                      <span className="text-sm font-medium text-[var(--text-1)]">{repo.name}</span>
                      <span className="truncate text-[11px] text-[var(--text-3)]" style={mono} title={repo.root}>
                        {tildify(repo.root)}
                      </span>
                    </span>
                    <RepoSummaryPills repo={repo} active={active} />
                    <span
                      className="w-16 shrink-0 text-right text-[11px] text-[var(--text-3)]"
                      title="last Claude session in this repo"
                    >
                      {ago(repo.lastSessionAt)}
                    </span>
                  </button>
                  {isOpen && (
                    <RepoDetail
                      repo={repo}
                      active={active}
                      onRepoUpdated={(updated) =>
                        setRepos((cur) => cur?.map((r) => (r.root === updated.root ? updated : r)))
                      }
                    />
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
