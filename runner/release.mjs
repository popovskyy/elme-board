// Done on the board, as git steps: ticket -> base (production) -> push -> staging.
//
// Rules:
// - Staging only ever receives the base branch (fast-forward, or a merge when it has commits of its own). Never forced.
// - A merge conflict in the built css alone is solved by building the css again from the merged sources.
//   Any other conflict stops, with everything as it was.
// - Nothing is pushed when the local base holds commits that are not on the server and not this ticket's.
//
// releaseTicket throws when nothing was merged. Once the ticket is in the local base it returns a result instead;
// `error` then says what did not reach the server. Running it again for the same ticket finishes the job.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const THEME = 'app/design/frontend/Elme/default/web';

/** The one built file that is committed, and how to build it again. */
export const THEME_CSS = {
  file: `${THEME}/css/styles.css`,
  run: (repo) => execFileSync('npm', ['run', 'build'], {
    cwd: path.join(repo, THEME, 'tailwind'), stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
  }),
};

/** What the ticket log says after a release: what reached the server and what did not. */
export function releaseNote(result, { branch, base, remote, push, staging }) {
  const lines = [`Merged \`${branch}\` into \`${base}\`${result.pushed ? ` and pushed \`${remote}/${base}\`` : ' on the PC'}.`];
  if (result.rebuilt.length) lines.push(`Only the built styles.css conflicted, so it was built again from the merged sources (${result.rebuilt.join(', ')}).`);
  if (!push) lines.push(`Auto-push is off: push \`${base}\` to ${remote} yourself when it should reach the company repo.`);
  if (result.staging.how === 'already there') {
    lines.push(`\`${remote}/${staging}\` already had it, so nothing new was pushed there.`);
  } else if (result.staging.state === 'updated') {
    lines.push(`\`${remote}/${staging}\` is updated (${result.staging.how}). This starts the server deploy. `
      + 'A push is not proof that the deploy worked: check the pipeline and the site.');
  }
  if (result.error) lines.push(`${result.error}\n\nFix the cause, then press Retry merge on this ticket.`);
  return lines.join('\n');
}

/** git in one repository. The timeout keeps a hung SSH connection from stopping the runner for good. */
function gitIn(repo) {
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], timeout: 3 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 }).toString().trim();
  const ok = (...args) => { try { git(...args); return true; } catch { return false; } };
  return { git, ok };
}
const why = (e) => String(e.stderr || e.message || e).trim().split('\n').filter(Boolean).slice(-6).join('\n').slice(0, 600);

/**
 * Merges `ref` into the checked-out branch. A conflict in the built file alone is solved by building it again.
 * On any other failure the branch is left as it was; the thrown error says why, `conflicts` lists the files.
 * The tracked tree must be clean.
 */
export function mergeRebuilding({ repo, ref, message, rebuild, noFastForward = false }) {
  const { git } = gitIn(repo);
  try {
    git('merge', '-q', ...(noFastForward ? ['--no-ff'] : []), '-m', message, ref);
    return { rebuilt: false };
  } catch (e) {
    const conflicts = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    try {
      if (!rebuild || conflicts.length !== 1 || conflicts[0] !== rebuild.file) {
        throw new Error(conflicts.length ? `Merge conflict in: ${conflicts.join(', ')}` : why(e));
      }
      rebuildBuiltFile(repo, ref, rebuild);
      git('commit', '-q', '-m', message);
      return { rebuilt: true };
    } catch (failure) {
      git('reset', '-q', '--merge'); // back to the commit we started from
      failure.conflicts = conflicts;
      throw failure;
    }
  }
}

// The css is one minified line, so two tickets that both rebuilt it always conflict. Build it from the merged
// sources, and refuse a build that dropped a class both sides had (the sign of a build that missed files).
function rebuildBuiltFile(repo, ref, rebuild) {
  const { git } = gitIn(repo);
  const file = rebuild.file;
  const classes = (css) => new Set(css.match(/\.-?[_a-zA-Z](?:[-_a-zA-Z0-9]|\\.)*/g) || []);
  const ours = classes(git('show', `HEAD:${file}`));
  const theirs = classes(git('show', `${ref}:${file}`));
  git('checkout', '--ours', '--', file);
  rebuild.run(repo);
  const text = readFileSync(path.join(repo, file), 'utf8');
  if (!text.trim() || /^(<{7}|>{7}) /m.test(text)) throw new Error(`Rebuilding ${file} gave an empty or conflicted file.`);
  const built = classes(text);
  const lost = [...ours].filter((c) => theirs.has(c) && !built.has(c));
  if (lost.length) throw new Error(`Rebuilding ${file} lost classes that both sides had: ${lost.slice(0, 8).join(' ')}`);
  const touched = git('diff', '--name-only').split('\n').filter((f) => f && f !== file);
  if (touched.length) {
    git('checkout', '--', ...touched);
    throw new Error(`The build also changed other files: ${touched.slice(0, 8).join(', ')}`);
  }
  git('add', '--', file);
}

/** A rebuild given as data ({file, cmd, cwd}, from the project settings): `cmd` runs in bash in `cwd` of the repo. */
export function rebuildFrom(spec) {
  if (!spec?.file || !spec?.cmd) return null;
  return {
    file: spec.file,
    run: (repo) => execFileSync('bash', ['-c', spec.cmd], {
      cwd: path.join(repo, spec.cwd || '.'), stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
    }),
  };
}

/** Folders where a branch is checked out (`git worktree list`), other than `repo`. */
export function checkedOutElsewhere(repo, branch) {
  const { git } = gitIn(repo);
  const here = path.resolve(repo);
  const out = [];
  let dir = null;
  for (const line of git('worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice(9);
    else if (line === `branch refs/heads/${branch}` && dir && path.resolve(dir) !== here) out.push(dir);
  }
  return out;
}

/**
 * `detached`: the repo is the runner's own base worktree. The base branch is never checked out there (it may be
 * checked out nowhere, and must not be taken from anyone): the merge happens on a detached HEAD and the branch ref
 * is then moved with update-ref, only from the sha it had. A base checked out in another folder is refused, because
 * moving it would change that folder's files under its owner.
 */
export function releaseTicket({ repo, branch, base, remote, push, staging, ticket, rebuild, detached = false }) {
  const { git, ok } = gitIn(repo);
  if (detached) {
    const busy = checkedOutElsewhere(repo, base);
    if (busy.length) throw new Error(`\`${base}\` is checked out in ${busy.join(', ')}, so the runner does not move it. Switch that folder to another branch, then press Retry merge.`);
  }
  const B = detached ? 'HEAD' : base; // the commit the base branch is being built on
  let baseSha = null;
  const keep = () => { // detached: move the base branch to what HEAD now is, only if nobody moved it meanwhile
    if (!detached) return;
    const head = git('rev-parse', 'HEAD');
    if (head !== baseSha) git('update-ref', '-m', `board: ${ticket.id}`, `refs/heads/${base}`, head, baseSha);
    baseSha = head;
  };
  const result = { merged: null, pushed: false, staging: { state: 'off', how: null, sha: null }, rebuilt: [], error: null };

  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('Working tree has uncommitted changes. Commit or stash, then press Done again.');
  }
  const online = ok('remote', 'get-url', remote) && ok('fetch', '--prune', remote);
  if (push && !online) throw new Error(`Cannot reach \`${remote}\`, so nothing was merged. Press Done again when it answers.`);
  if (detached) {
    if (!ok('rev-parse', '--verify', '--quiet', `refs/heads/${base}`)) throw new Error(`Branch \`${base}\` not found on the PC.`);
    baseSha = git('rev-parse', `refs/heads/${base}`);
    git('checkout', '-q', '--detach', baseSha);
  } else git('checkout', '-q', base);
  const onServer = `refs/remotes/${remote}/${base}`;
  if (online && ok('rev-parse', '--verify', '--quiet', onServer) && !ok('merge-base', '--is-ancestor', onServer, B)) {
    if (!ok('merge-base', '--is-ancestor', B, onServer)) {
      throw new Error(`Local \`${base}\` and \`${remote}/${base}\` have diverged. Fix it by hand (git log ${remote}/${base}..${base}), then retry.`);
    }
    git('merge', '-q', '--ff-only', onServer);
    keep();
  }
  if (!ok('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) throw new Error(`Branch \`${branch}\` not found on the PC.`);
  // A branch with no common history would drag the whole old history into the base branch and, on push, into the company repo.
  if (!ok('merge-base', B, branch)) throw new Error(`Branch \`${branch}\` has no common history with \`${base}\`: it cannot be merged.`);
  if (push && ok('rev-parse', '--verify', '--quiet', onServer)) {
    const strangers = git('log', '--format=%H%x09%s', `${onServer}..${B}`).split('\n').filter(Boolean)
      .map((line) => line.split('\t'))
      .filter(([sha, subject]) => !subject.startsWith(`Merge ${ticket.id}:`) && !ok('merge-base', '--is-ancestor', sha, branch));
    if (strangers.length) {
      throw new Error(`\`${base}\` has ${strangers.length} local commit(s) that are not on the server and not part of ${ticket.id}, `
        + `so pushing would publish them: ${strangers.slice(0, 5).map(([sha, s]) => `${sha.slice(0, 7)} ${s}`).join('; ')}. `
        + 'If they are from a ticket whose push failed, press Retry merge on that ticket first. Otherwise push or remove them yourself.');
    }
  }

  const merge = (ref, message, label) => {
    if (mergeRebuilding({ repo, ref, message, rebuild, noFastForward: true }).rebuilt) result.rebuilt.push(label);
  };

  if (!ok('merge-base', '--is-ancestor', branch, B)) merge(branch, `Merge ${ticket.id}: ${ticket.title}`, base);
  keep();
  result.merged = git('rev-parse', B);

  if (!push) return result;
  if (staging) result.staging = { state: 'skipped', how: null, sha: null };
  try {
    git('push', '-q', remote, `${base}:refs/heads/${base}`);
    result.pushed = true;
  } catch (e) {
    result.error = `Merged on the PC, but the push of ${base} failed, so nothing reached the server:\n${why(e)}`;
    return result;
  }
  if (!staging) return result;

  try {
    git('fetch', '--prune', remote);
    const stagingRef = `refs/remotes/${remote}/${staging}`;
    if (!ok('rev-parse', '--verify', '--quiet', stagingRef)) throw new Error(`There is no ${staging} branch on ${remote}.`);
    if (ok('merge-base', '--is-ancestor', result.merged, stagingRef)) {
      result.staging = { state: 'updated', how: 'already there', sha: git('rev-parse', stagingRef) };
    } else if (ok('merge-base', '--is-ancestor', stagingRef, result.merged)) {
      git('push', '-q', remote, `${result.merged}:refs/heads/${staging}`);
      result.staging = { state: 'updated', how: 'fast-forward', sha: result.merged };
    } else {
      // Staging has commits of its own: merge the base into them, without touching any local branch.
      git('checkout', '-q', '--detach', stagingRef);
      try {
        merge(result.merged, `Merge ${base} into ${staging} (after ${ticket.id})`, staging);
        git('push', '-q', remote, `HEAD:refs/heads/${staging}`);
        result.staging = { state: 'updated', how: 'merge', sha: git('rev-parse', 'HEAD') };
      } finally {
        if (detached) git('checkout', '-q', '--detach', result.merged); else git('checkout', '-q', base);
      }
    }
  } catch (e) {
    result.staging = { state: 'failed', how: null, sha: null };
    result.error = `${base} is merged and pushed, but ${staging} was not updated:\n${why(e)}`;
  }
  return result;
}
