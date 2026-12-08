import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import type { Project } from './store';

// The server and the runner live on the same PC, so a project's repo paths are checked here before they are saved:
// the folder exists, it is a git repository, the base branch is there (locally or on the remote).
export function checkRepos(p: Project): string[] {
  const problems: string[] = [];
  for (const r of p.repos) {
    if (!existsSync(r.path) || !statSync(r.path).isDirectory()) { problems.push(`${r.key}: folder ${r.path} does not exist`); continue; }
    const git = (...args: string[]) => execFileSync('git', ['-C', r.path, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).toString().trim();
    try { git('rev-parse', '--git-dir'); } catch { problems.push(`${r.key}: ${r.path} is not a git repository`); continue; }
    const has = (ref: string) => { try { git('rev-parse', '--verify', '--quiet', ref); return true; } catch { return false; } };
    if (!has(`refs/heads/${r.baseBranch}`) && !has(`refs/remotes/${r.remote || 'origin'}/${r.baseBranch}`)) {
      problems.push(`${r.key}: branch ${r.baseBranch} is not in ${r.path} (commit something first in a new repository)`);
    }
    if (r.stagingBranch && !has(`refs/remotes/${r.remote || 'origin'}/${r.stagingBranch}`)) {
      problems.push(`${r.key}: ${r.remote || 'origin'}/${r.stagingBranch} not found (fetch first)`);
    }
  }
  return problems;
}
