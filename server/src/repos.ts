import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Express, Request, Response } from "express";

/**
 * Branches and worktrees of every git repo a Claude session has worked in on
 * this machine. The repo list comes from the `cwd` recorded in each session
 * transcript under ~/.claude/projects, so a project shows up as soon as one
 * session ran in it, and worktrees of the same repo are grouped together.
 */

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  /** the repo's own checkout, not an added worktree */
  main: boolean;
  /** git says the folder is gone and the entry can be pruned */
  prunable: boolean;
  locked: boolean;
  /** number of changed or untracked files; undefined when status failed */
  changes?: number;
}

export interface BranchInfo {
  name: string;
  upstream?: string;
  ahead: number;
  behind: number;
  /** the upstream branch was deleted on the remote */
  gone: boolean;
  lastCommitAt: number;
  subject: string;
  /** fully merged into the default branch */
  merged: boolean;
  /** path of the worktree that has this branch checked out */
  worktree?: string;
  /** full commit id of the branch tip */
  sha: string;
  /** the newest GitHub pull request opened from this branch, if any */
  pr?: PullRequestInfo;
  /** commits on this branch that the default branch doesn't have; 0 for finished branches */
  notInMain: number;
  /**
   * other branches that already contain all of this branch's unmerged
   * commits; empty means the work exists on this branch only
   */
  alsoIn: string[];
  /**
   * safe to delete: merged into the default branch, or its PR was merged on
   * GitHub with exactly this tip (a squash merge leaves no trace in local git)
   */
  done: boolean;
}

export interface PullRequestInfo {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  /** the branch tip is the commit the PR was opened or merged with */
  headMatches: boolean;
  /** full commit id the PR was last pushed with */
  headSha: string;
  /** epoch millis the PR was merged, when it was */
  mergedAt?: number;
}

export interface RepoInfo {
  root: string;
  name: string;
  defaultBranch?: string;
  /** epoch millis of the newest session transcript in this repo or its worktrees */
  lastSessionAt: number;
  worktrees: WorktreeInfo[];
  branches: BranchInfo[];
  /** what "in main" is measured against: origin's copy of the default branch when there is one */
  baseRef?: string;
  error?: string;
}

/** A branch committed to within this window counts as being worked on. */
const RECENT_MS = 7 * 24 * 60 * 60_000;

const GIT_TIMEOUT_MS = 15_000;
// launchd starts the server with a minimal PATH, so look for Homebrew's gh too
const GH_BIN =
  process.env.GH_BIN ?? (fs.existsSync("/opt/homebrew/bin/gh") ? "/opt/homebrew/bin/gh" : "gh");
const CONCURRENCY = 6;

/** Deleting a worktree folder (node_modules and all) can take minutes, far longer than a read. */
const GIT_DELETE_TIMEOUT_MS = 5 * 60_000;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        // a stopped process prints no reason of its own, so say what happened
        const timedOut = (err as { killed?: boolean }).killed === true;
        reject(
          Object.assign(err, {
            stderr: timedOut
              ? `git took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped. The folder may be partly deleted: try again.`
              : stderr,
          }),
        );
      },
    );
  });
}

interface RawPr {
  number: number;
  state: PullRequestInfo["state"];
  url: string;
  headRefName: string;
  headRefOid: string;
  mergedAt?: string | null;
}

/**
 * Recent pull requests of the repo's GitHub remote, newest first. Empty when
 * the repo isn't on GitHub or gh isn't signed in: the panel then simply shows
 * no PR labels.
 */
function pullRequests(root: string): Promise<RawPr[]> {
  // PR state changes slowly and a GitHub call takes seconds, so answer from the
  // last list and refresh it in the background once it is older than PR_TTL_MS
  const hit = prCache.get(root);
  if (hit) {
    if (Date.now() - hit.ts > PR_TTL_MS && !hit.pending) {
      hit.pending = fetchPullRequests(root).then((data) => {
        prCache.set(root, { ts: Date.now(), data });
        return data;
      });
    }
    return Promise.resolve(hit.data);
  }
  return fetchPullRequests(root).then((data) => {
    prCache.set(root, { ts: Date.now(), data });
    return data;
  });
}

const PR_TTL_MS = 5 * 60_000;
const prCache = new Map<string, { ts: number; data: RawPr[]; pending?: Promise<RawPr[]> }>();

function fetchPullRequests(root: string): Promise<RawPr[]> {
  return new Promise((resolve) => {
    execFile(
      GH_BIN,
      ["pr", "list", "--state", "all", "--limit", "300", "--json", "number,state,url,headRefName,headRefOid,mergedAt"],
      { cwd: root, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        try {
          resolve(JSON.parse(stdout) as RawPr[]);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

/**
 * The newest pull request opened from one branch, for branches the recent PR
 * list does not reach (a busy repo's 300 newest PRs can cover only a week or
 * two). Hits and misses are both cached, so a branch that never had a PR costs
 * one GitHub call per PR_TTL_MS.
 */
function pullRequestForBranch(root: string, branch: string): Promise<RawPr | undefined> {
  const key = `${root}\0${branch}`;
  const hit = branchPrCache.get(key);
  if (hit && Date.now() - hit.ts <= PR_TTL_MS) return Promise.resolve(hit.data);
  return new Promise((resolve) => {
    execFile(
      GH_BIN,
      ["pr", "list", "--state", "all", "--head", branch, "--limit", "1", "--json", "number,state,url,headRefName,headRefOid,mergedAt"],
      { cwd: root, timeout: 20_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        // on a failed call keep the previous answer and don't cache the failure
        if (err) return resolve(hit?.data);
        let data: RawPr | undefined;
        try {
          data = (JSON.parse(stdout) as RawPr[])[0];
        } catch {
          return resolve(hit?.data);
        }
        branchPrCache.set(key, { ts: Date.now(), data });
        resolve(data);
      },
    );
  });
}

const branchPrCache = new Map<string, { ts: number; data: RawPr | undefined }>();

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ── session folders → working directories ────────────────────────────

function projectsRoot(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
}

/** A session folder's cwd never changes, so a found value is kept for the server's life. */
const cwdBySlug = new Map<string, string>();

/** Reads the first `cwd` field from the start of a transcript. */
function cwdFromTranscript(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.subarray(0, n).toString("utf8"));
    return m ? (JSON.parse(`"${m[1]}"`) as string) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

interface SessionDir {
  cwd: string;
  lastSessionAt: number;
}

function sessionDirs(): SessionDir[] {
  const root = projectsRoot();
  let slugs: string[];
  try {
    slugs = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: SessionDir[] = [];
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    let files: { file: string; mtimeMs: number }[];
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
          const file = path.join(dir, f);
          return { file, mtimeMs: fs.statSync(file).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      continue;
    }
    if (files.length === 0) continue;

    let cwd = cwdBySlug.get(slug);
    if (!cwd) {
      for (const f of files.slice(0, 5)) {
        cwd = cwdFromTranscript(f.file);
        if (cwd) break;
      }
      if (!cwd) continue;
      cwdBySlug.set(slug, cwd);
    }
    out.push({ cwd, lastSessionAt: files[0].mtimeMs });
  }
  return out;
}

/** The main checkout of the repo a folder belongs to, or undefined when it is not in a repo. */
async function repoRootOf(cwd: string): Promise<string | undefined> {
  if (!fs.existsSync(cwd)) return undefined;
  try {
    const common = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    // a normal repo keeps its data in <root>/.git; a bare repo has no checkout to show
    return path.basename(common) === ".git" ? path.dirname(common) : undefined;
  } catch {
    return undefined;
  }
}

// ── one repo ─────────────────────────────────────────────────────────

function parseWorktrees(porcelain: string, root: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  for (const block of porcelain.split("\n\n")) {
    const lines = block.split("\n").filter(Boolean);
    const wtLine = lines.find((l) => l.startsWith("worktree "));
    if (!wtLine) continue;
    const wtPath = wtLine.slice("worktree ".length);
    const branchLine = lines.find((l) => l.startsWith("branch "));
    const headLine = lines.find((l) => l.startsWith("HEAD "));
    out.push({
      path: wtPath,
      branch: branchLine?.slice("branch ".length).replace(/^refs\/heads\//, ""),
      head: headLine?.slice("HEAD ".length, "HEAD ".length + 8),
      detached: lines.includes("detached"),
      main: path.resolve(wtPath) === path.resolve(root),
      prunable: lines.some((l) => l.startsWith("prunable")),
      locked: lines.some((l) => l.startsWith("locked")),
    });
  }
  return out;
}

function parseTrack(track: string): { ahead: number; behind: number; gone: boolean } {
  return {
    ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
    gone: track.includes("gone"),
  };
}

async function defaultBranchOf(root: string, branchNames: string[]): Promise<string | undefined> {
  try {
    const ref = (await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
    const name = ref.replace(/^origin\//, "");
    if (branchNames.includes(name)) return name;
  } catch {
    // no remote HEAD recorded, so fall back to the usual names
  }
  return ["main", "master", "develop"].find((n) => branchNames.includes(n));
}

async function inspectRepo(root: string, lastSessionAt: number): Promise<RepoInfo> {
  const repo: RepoInfo = { root, name: path.basename(root), lastSessionAt, worktrees: [], branches: [] };
  try {
    repo.worktrees = parseWorktrees(await git(root, ["worktree", "list", "--porcelain"]), root);

    const sep = "\x1f";
    const prsPromise = pullRequests(root);
    const refs = await git(root, [
      "for-each-ref",
      "refs/heads",
      `--format=%(refname:short)${sep}%(upstream:short)${sep}%(upstream:track)${sep}%(committerdate:unix)${sep}%(objectname)${sep}%(subject)`,
    ]);
    const wtByBranch = new Map(repo.worktrees.filter((w) => w.branch).map((w) => [w.branch!, w.path]));
    repo.branches = refs
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, upstream, track, date, sha, subject] = line.split(sep);
        return {
          name,
          upstream: upstream || undefined,
          ...parseTrack(track ?? ""),
          lastCommitAt: Number(date) * 1000,
          subject: subject ?? "",
          merged: false,
          worktree: wtByBranch.get(name),
          sha,
          done: false,
          notInMain: 0,
          alsoIn: [],
        };
      });

    repo.defaultBranch = await defaultBranchOf(
      root,
      repo.branches.map((b) => b.name),
    );
    if (repo.defaultBranch) {
      const merged = new Set(
        (await git(root, ["branch", "--merged", repo.defaultBranch, "--format=%(refname:short)"]))
          .split("\n")
          .filter(Boolean),
      );
      for (const b of repo.branches) b.merged = b.name !== repo.defaultBranch && merged.has(b.name);
    }
    const prs = await prsPromise;
    // only ask GitHub per branch when the repo is on GitHub (the list came back)
    // and the branch still has work that the list cannot explain
    const olderPrs = new Map<string, RawPr>();
    if (prs.length) {
      const missing = repo.branches.filter(
        (b) => b.name !== repo.defaultBranch && !b.merged && !prs.some((p) => p.headRefName === b.name),
      );
      await mapLimit(missing, 4, async (b) => {
        const pr = await pullRequestForBranch(root, b.name);
        if (pr) olderPrs.set(b.name, pr);
      });
    }
    for (const b of repo.branches) {
      const pr = prs.find((p) => p.headRefName === b.name) ?? olderPrs.get(b.name);
      if (pr) {
        const mergedAt = pr.mergedAt ? Date.parse(pr.mergedAt) : undefined;
        b.pr = {
          number: pr.number,
          state: pr.state,
          url: pr.url,
          headSha: pr.headRefOid,
          mergedAt,
          // the PR merged this exact tip, a newer one, or (when the pushed
          // commit was rewritten) a tip no newer than the merge itself
          headMatches:
            pr.headRefOid === b.sha ||
            (mergedAt !== undefined && b.lastCommitAt <= mergedAt + 60_000 && b.ahead === 0) ||
            (await isAncestor(repo.root, b.sha, pr.headRefOid)),
        };
      }
      b.done =
        b.name !== repo.defaultBranch && (b.merged || (b.pr?.state === "MERGED" && b.pr.headMatches));
    }
    await findUnmergedWork(repo);
    repo.branches.sort((a, b) => b.lastCommitAt - a.lastCommitAt);

    await Promise.all(
      repo.worktrees
        .filter((w) => !w.prunable && fs.existsSync(w.path))
        .map(async (w) => {
          try {
            const status = await git(w.path, ["status", "--porcelain"]);
            w.changes = status.split("\n").filter(Boolean).length;
          } catch {
            w.changes = undefined;
          }
        }),
    );
  } catch (err) {
    repo.error = err instanceof Error ? err.message.split("\n")[0] : String(err);
  }
  return repo;
}

/**
 * Fills in, per branch, the commits that aren't in the default branch, and
 * which active branches lack them. "In main" is measured against origin's
 * copy of the default branch when it exists, since the local one is often
 * behind. Finished branches (merged, or merged as a PR) are left out.
 */
async function findUnmergedWork(repo: RepoInfo): Promise<void> {
  if (!repo.defaultBranch) return;
  const remoteBase = `refs/remotes/origin/${repo.defaultBranch}`;
  repo.baseRef = await git(repo.root, ["rev-parse", "--verify", "-q", remoteBase])
    .then(() => `origin/${repo.defaultBranch}`)
    .catch(() => repo.defaultBranch);

  const now = Date.now();
  const active = (b: BranchInfo) => Boolean(b.worktree) || now - b.lastCommitAt < RECENT_MS;
  const candidates = repo.branches.filter((b) => b.name !== repo.defaultBranch && (!b.done || active(b)));

  // each branch's own commits beyond main; a commit beyond main is on branch X
  // exactly when it appears in X's list, so the comparison is plain set work
  const own = new Map<string, Set<string>>();
  await Promise.all(
    candidates.map(async (b) => {
      try {
        let shas: string[];
        if (b.pr?.state === "MERGED" && b.pr.mergedAt) {
          // a squash merge leaves the branch's commits out of main for good,
          // so only commits made after the merge are still unshipped
          const since = new Date(b.pr.mergedAt + 60_000).toISOString();
          const out = await git(repo.root, ["rev-list", "--max-count=1000", `--since=${since}`, `${repo.baseRef}..${b.sha}`]);
          shas = out.split("\n").filter(Boolean);
        } else {
          // git cherry marks commits whose change is already in main ("-"),
          // even under another id after a rebase or a one-commit squash
          const out = await git(repo.root, ["cherry", repo.baseRef!, b.sha]);
          shas = out
            .split("\n")
            .filter((l) => l.startsWith("+ "))
            .map((l) => l.slice(2).trim());
        }
        own.set(b.name, new Set(shas));
      } catch {
        own.set(b.name, new Set());
      }
    }),
  );

  for (const b of candidates) {
    if (b.done) continue;
    const mine = own.get(b.name) ?? new Set<string>();
    b.notInMain = mine.size;
    if (mine.size === 0) continue;
    for (const other of candidates) {
      if (other === b) continue;
      const theirs = own.get(other.name) ?? new Set<string>();
      let all = true;
      for (const c of mine) if (!theirs.has(c)) all = false;
      if (all) b.alsoIn.push(other.name);
    }
  }
}

function isAncestor(root: string, older: string, newer: string): Promise<boolean> {
  return git(root, ["merge-base", "--is-ancestor", older, newer]).then(
    () => true,
    () => false,
  );
}

async function collectRepos(): Promise<RepoInfo[]> {
  const dirs = sessionDirs();
  const lastByRoot = new Map<string, number>();
  const roots = await mapLimit(dirs, CONCURRENCY, (d) => repoRootOf(d.cwd));
  dirs.forEach((d, i) => {
    const root = roots[i];
    if (!root) return;
    lastByRoot.set(root, Math.max(lastByRoot.get(root) ?? 0, d.lastSessionAt));
  });
  const repos = await mapLimit([...lastByRoot], CONCURRENCY, ([root, last]) => inspectRepo(root, last));
  return repos.sort((a, b) => b.lastSessionAt - a.lastSessionAt);
}

let cache: { ts: number; data: RepoInfo[] } | undefined;
let inflight: Promise<RepoInfo[]> | undefined;
const TTL_MS = 60_000;

export function registerRepoRoutes(app: Express): void {
  app.get("/repos", async (req: Request, res: Response) => {
    if (req.query.fresh !== "1" && cache && Date.now() - cache.ts < TTL_MS) {
      res.json({ repos: cache.data, ts: cache.ts, cached: true });
      return;
    }
    try {
      inflight ??= collectRepos().finally(() => (inflight = undefined));
      const data = await inflight;
      cache = { ts: Date.now(), data };
      res.json({ repos: data, ts: cache.ts, cached: false });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Deletes a local branch. Without `force` git refuses a branch that is not
   * merged, so nothing unpushed is lost by accident. The remote branch is
   * never touched.
   */
  app.post("/repos/branches/delete", async (req: Request, res: Response) => {
    const { root, branch, force } = (req.body ?? {}) as { root?: unknown; branch?: unknown; force?: unknown };
    if (typeof root !== "string" || typeof branch !== "string" || !branch || branch.startsWith("-")) {
      res.status(400).json({ error: "Send the repo folder and a branch name." });
      return;
    }
    // only repos this overview found, so the route can't be pointed at any folder on disk
    const known = cache?.data.find((r) => r.root === root);
    if (!known) {
      res.status(404).json({ error: "Unknown repo. Refresh the projects list and try again." });
      return;
    }
    if (branch === known.defaultBranch) {
      res.status(400).json({ error: `${branch} is the default branch and can't be deleted here.` });
      return;
    }
    const wt = known.worktrees.find((w) => w.branch === branch);
    if (wt) {
      res.status(409).json({
        error: `${branch} is checked out in ${wt.path}. Switch that folder to another branch, or remove the worktree, first.`,
      });
      return;
    }
    try {
      // a branch whose PR was merged on GitHub is safe even though local git can't see the squash merge
      const done = known.branches.find((b) => b.name === branch)?.done === true;
      await git(root, ["branch", force === true || done ? "-D" : "-d", branch]);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? "";
      const msg = err instanceof Error ? err.message : String(err);
      const notMerged = /not fully merged/.test(stderr + msg);
      res.status(409).json({
        error: notMerged
          ? `${branch} has commits that are not merged. Force delete removes them for good unless they exist elsewhere.`
          : (stderr.trim() || msg).split("\n")[0],
        notMerged,
      });
      return;
    }
    res.json({ repo: await refreshRepo(known) });
  });

  /**
   * Removes a worktree through git, so its folder and git's record of it go
   * together. Without `force` git refuses a worktree with uncommitted or
   * untracked files. The branch it had checked out is kept.
   */
  app.post("/repos/worktrees/remove", async (req: Request, res: Response) => {
    const { root, path: wtPath, force } = (req.body ?? {}) as { root?: unknown; path?: unknown; force?: unknown };
    if (typeof root !== "string" || typeof wtPath !== "string") {
      res.status(400).json({ error: "Send the repo folder and the worktree folder." });
      return;
    }
    const known = cache?.data.find((r) => r.root === root);
    const wt = known?.worktrees.find((w) => w.path === wtPath);
    if (!known || !wt) {
      res.status(404).json({ error: "Unknown worktree. Refresh the projects list and try again." });
      return;
    }
    if (wt.main) {
      res.status(400).json({ error: "This is the repo's own folder, not an added worktree." });
      return;
    }
    if (wt.prunable) {
      res.status(400).json({ error: "The folder is already gone. Use Prune to clear git's record of it." });
      return;
    }
    if (wt.locked) {
      res.status(409).json({ error: `The worktree is locked. Unlock it first with: git worktree unlock ${wt.path}` });
      return;
    }
    try {
      await git(root, ["worktree", "remove", ...(force === true ? ["--force"] : []), wt.path], GIT_DELETE_TIMEOUT_MS);
    } catch (err) {
      const stderr = ((err as { stderr?: string }).stderr ?? "").trim();
      const dirty = /modified or untracked files/.test(stderr);
      res.status(409).json({
        error: dirty
          ? "Has uncommitted or untracked files. Force remove deletes them."
          : (stderr || (err instanceof Error ? err.message : String(err))).split("\n")[0],
        dirty,
      });
      return;
    }
    res.json({ repo: await refreshRepo(known) });
  });

  /** Clears git's records of worktrees whose folder no longer exists. Touches no files. */
  app.post("/repos/worktrees/prune", async (req: Request, res: Response) => {
    const { root } = (req.body ?? {}) as { root?: unknown };
    const known = typeof root === "string" ? cache?.data.find((r) => r.root === root) : undefined;
    if (!known) {
      res.status(404).json({ error: "Unknown repo. Refresh the projects list and try again." });
      return;
    }
    try {
      await git(known.root, ["worktree", "prune"]);
    } catch (err) {
      const stderr = ((err as { stderr?: string }).stderr ?? "").trim();
      res.status(500).json({ error: (stderr || String(err)).split("\n")[0] });
      return;
    }
    res.json({ repo: await refreshRepo(known) });
  });
}

export function registerCleanupRoute(app: Express): void {
  /**
   * Removes the listed finished branches in one go: each branch's worktree is
   * removed through git first (only when it has no uncommitted files), then
   * the branch is deleted. Every branch is re-checked against the repo's
   * current state, so a stale list from the page can't delete unfinished work.
   */
  app.post("/repos/cleanup", async (req: Request, res: Response) => {
    const { root, branches } = (req.body ?? {}) as { root?: unknown; branches?: unknown };
    const known = typeof root === "string" ? cache?.data.find((r) => r.root === root) : undefined;
    if (!known || !Array.isArray(branches) || !branches.every((b) => typeof b === "string")) {
      res.status(400).json({ error: "Send a known repo folder and a list of branch names." });
      return;
    }
    const current = await inspectRepo(known.root, known.lastSessionAt);
    const results: { branch: string; ok: boolean; error?: string }[] = [];
    let pruned = false;
    for (const name of branches as string[]) {
      const b = current.branches.find((x) => x.name === name);
      if (!b || !b.done) {
        results.push({ branch: name, ok: false, error: "not finished: not merged and no merged PR with this exact commit" });
        continue;
      }
      try {
        const wt = current.worktrees.find((w) => w.branch === name);
        if (wt?.main) throw new Error("checked out in the repo's own folder");
        if (wt?.locked) throw new Error("its worktree is locked");
        if (wt?.prunable) {
          if (!pruned) await git(current.root, ["worktree", "prune"]);
          pruned = true;
        } else if (wt) {
          if (wt.changes !== 0) throw new Error("its worktree has uncommitted files");
          await git(current.root, ["worktree", "remove", wt.path], GIT_DELETE_TIMEOUT_MS);
        }
        await git(current.root, ["branch", "-D", name]);
        results.push({ branch: name, ok: true });
      } catch (err) {
        const stderr = ((err as { stderr?: string }).stderr ?? "").trim();
        results.push({
          branch: name,
          ok: false,
          error: (stderr || (err instanceof Error ? err.message : String(err))).split("\n")[0],
        });
      }
    }
    res.json({ repo: await refreshRepo(known), results });
  });
}

/** Re-reads one repo after a change and swaps it into the cached list. */
async function refreshRepo(known: RepoInfo): Promise<RepoInfo> {
  const fresh = await inspectRepo(known.root, known.lastSessionAt);
  if (cache) cache.data = cache.data.map((r) => (r.root === known.root ? fresh : r));
  return fresh;
}
