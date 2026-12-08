// Where the runner works on a project's repo.
//
// inplace (Elme): in the repo folder itself, as before projects existed. Docker mounts that folder, so the agent's
//   work has to be there; the runner switches its branches.
// worktree (every other repo): two git worktrees of its own under WORKTREES_ROOT/<project>/:
//   <repo>        the agent's folder; the runner checks ticket branches out here, or the base on a detached HEAD;
//   <repo>@base   where Done merges, always on a detached HEAD (release.mjs moves the base branch with update-ref).
//   The owner's own folder of that repo keeps its branch and its files: the runner never checks anything out there.
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitIn } from './exec.mjs';

export const defaultRoot = () => process.env.WORKTREES_ROOT || path.join(os.homedir(), '.board-worktrees');

/** The folders for a (project, repo) pair, without touching the disk. */
export function workspacePaths(projectId, repo, root = defaultRoot()) {
  if (repo.mode === 'inplace') return { work: repo.path, base: repo.path, detached: false };
  const work = path.join(root, projectId, repo.key);
  return { work, base: `${work}@base`, detached: true };
}

/** Makes sure the folders exist and are worktrees of this repo. Returns workspacePaths(). Throws a readable error. */
export async function ensureWorkspace(projectId, repo, root = defaultRoot()) {
  if (!existsSync(repo.path)) throw new Error(`Repo folder ${repo.path} does not exist on this PC.`);
  const main = gitIn(repo.path);
  if (!(await main.ok(['rev-parse', '--git-dir']))) throw new Error(`${repo.path} is not a git repository.`);
  const ws = workspacePaths(projectId, repo, root);
  if (!ws.detached) return ws;
  const common = await commonDir(repo.path);
  for (const dir of [ws.work, ws.base]) {
    if (existsSync(dir)) {
      const here = gitIn(dir);
      if ((await here.ok(['rev-parse', '--is-inside-work-tree'])) && (await commonDir(dir)) === common) continue;
      throw new Error(`${dir} exists but is not a worktree of ${repo.path}. Move it away, then rerun.`);
    }
    await main.git(['worktree', 'prune']);
    mkdirSync(path.dirname(dir), { recursive: true });
    await main.git(['worktree', 'add', '--detach', dir, await startPoint(main, repo)]);
  }
  return ws;
}

async function commonDir(dir) {
  const d = await gitIn(dir).git(['rev-parse', '--git-common-dir']);
  return path.resolve(dir, d);
}

/** The local base branch, else the remote's, else whatever the repo has checked out. */
async function startPoint(main, repo) {
  for (const ref of [`refs/heads/${repo.baseBranch}`, `refs/remotes/${repo.remote || 'origin'}/${repo.baseBranch}`]) {
    if (await main.ok(['rev-parse', '--verify', '--quiet', ref])) return ref;
  }
  return 'HEAD';
}

/** Folders where `branch` is checked out, other than `except`. */
export async function checkedOutIn(repoPath, branch, except) {
  const out = [];
  let dir = null;
  for (const line of (await gitIn(repoPath).git(['worktree', 'list', '--porcelain'])).split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice(9);
    else if (line === `branch refs/heads/${branch}` && dir && (!except || path.resolve(dir) !== path.resolve(except))) out.push(dir);
  }
  return out;
}

/** git's "already checked out / used by worktree at X" as a sentence for the board, or null for any other error. */
export function branchInUse(err, branch) {
  const m = String(err?.stderr || err?.message || err).match(/(?:already checked out|already used by worktree) at '?([^'\n]+)'?/);
  return m ? `Branch \`${branch}\` is checked out in ${m[1]}. The runner works in its own folder and does not take branches from yours: switch that folder to another branch, then rerun.` : null;
}
