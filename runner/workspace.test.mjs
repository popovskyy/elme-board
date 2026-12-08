// Worktree projects: the runner's own folders, Done on a detached HEAD, and the owner's folder left alone.
// Real git in throwaway repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWorkspace, workspacePaths, checkedOutIn, branchInUse } from './workspace.mjs';
import { run, gitIn, resolveBin } from './exec.mjs';
import { releaseAsync, mergeAsync } from './jobs.mjs';
import { parseEnv } from '../lib/env.mjs';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const put = (dir, file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };

/** The owner's repo on `main`, then switched to their own branch `mine` with an uncommitted change. */
function setup(t, { ownerOnBase = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ws-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'owner');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) sh(repo, 'config', k, v);
  put(repo, 'a.txt', 'one\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'start');
  if (!ownerOnBase) sh(repo, 'checkout', '-qb', 'mine');
  put(repo, 'a.txt', 'owner is editing\n');
  const cfg = { key: 'shop', path: repo, mode: 'worktree', baseBranch: 'main', remote: 'origin', pushOnMerge: false, stagingBranch: '' };
  const owner = () => ({ branch: sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), status: sh(repo, 'status', '--porcelain'), file: readFileSync(path.join(repo, 'a.txt'), 'utf8') });
  return { root, repo, cfg, owner, wsRoot: path.join(root, 'wt') };
}

test('worktree mode: two folders of its own, created once, the owner\'s folder untouched', async (t) => {
  const s = setup(t);
  const before = s.owner();
  const ws = await ensureWorkspace('pb', s.cfg, s.wsRoot);
  assert.deepEqual(ws, workspacePaths('pb', s.cfg, s.wsRoot));
  assert.equal(ws.work, path.join(s.wsRoot, 'pb', 'shop'));
  assert.equal(ws.base, path.join(s.wsRoot, 'pb', 'shop@base'));
  for (const d of [ws.work, ws.base]) assert.equal(sh(d, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', `${d} is on a detached HEAD`);
  assert.equal(readFileSync(path.join(ws.work, 'a.txt'), 'utf8'), 'one\n', 'the worktree has the committed base, not the owner\'s edit');
  assert.deepEqual(await ensureWorkspace('pb', s.cfg, s.wsRoot), ws, 'second call reuses them');
  assert.deepEqual(s.owner(), before);
});

test('in place: the repo folder itself, nothing created', async (t) => {
  const s = setup(t);
  const ws = await ensureWorkspace('elme', { ...s.cfg, mode: 'inplace' }, s.wsRoot);
  assert.deepEqual(ws, { work: s.repo, base: s.repo, detached: false });
  assert.equal(existsSync(s.wsRoot), false);
});

test('a folder in the way that is not a worktree of the repo is refused, not overwritten', async (t) => {
  const s = setup(t);
  put(path.join(s.wsRoot, 'pb', 'shop'), 'keep.txt', 'x');
  await assert.rejects(ensureWorkspace('pb', s.cfg, s.wsRoot), /is not a worktree of/);
  assert.equal(readFileSync(path.join(s.wsRoot, 'pb', 'shop', 'keep.txt'), 'utf8'), 'x');
});

test('missing repo folder and a folder that is not git: readable errors', async (t) => {
  const s = setup(t);
  await assert.rejects(ensureWorkspace('pb', { ...s.cfg, path: path.join(s.root, 'nope') }, s.wsRoot), /does not exist/);
  mkdirSync(path.join(s.root, 'plain'));
  await assert.rejects(ensureWorkspace('pb', { ...s.cfg, path: path.join(s.root, 'plain') }, s.wsRoot), /not a git repository/);
});

test('Done in a worktree project, push off: the base branch moves, the owner keeps branch and edit', async (t) => {
  const s = setup(t);
  const ws = await ensureWorkspace('pb', s.cfg, s.wsRoot);
  sh(ws.work, 'checkout', '-qb', 'pb-1-x', 'main');
  put(ws.work, 'b.txt', 'ticket\n');
  sh(ws.work, 'add', '-A');
  sh(ws.work, 'commit', '-qm', 'PB-1 work');
  const before = s.owner();
  const r = await releaseAsync({ repo: ws.base, branch: 'pb-1-x', base: 'main', remote: 'origin', push: false, staging: '', detached: true, ticket: { id: 'PB-1', title: 'Add b' }, rebuild: null });
  assert.equal(r.pushed, false);
  assert.equal(sh(s.repo, 'log', '-1', '--format=%s', 'main'), 'Merge PB-1: Add b');
  assert.equal(r.merged, sh(s.repo, 'rev-parse', 'main'));
  assert.equal(sh(ws.base, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'base worktree stays detached');
  assert.deepEqual(s.owner(), before, 'owner branch, status and file unchanged');
  // Done again (Retry merge): nothing new, same result.
  const again = await releaseAsync({ repo: ws.base, branch: 'pb-1-x', base: 'main', remote: 'origin', push: false, staging: '', detached: true, ticket: { id: 'PB-1', title: 'Add b' }, rebuild: null });
  assert.equal(again.merged, r.merged);
});

test('Done refuses to move a base branch that the owner has checked out', async (t) => {
  const s = setup(t, { ownerOnBase: true });
  const ws = await ensureWorkspace('pb', s.cfg, s.wsRoot);
  sh(ws.work, 'checkout', '-qb', 'pb-2-y', 'main');
  put(ws.work, 'c.txt', 'y\n');
  sh(ws.work, 'add', '-A');
  sh(ws.work, 'commit', '-qm', 'PB-2 work');
  const main = sh(s.repo, 'rev-parse', 'main');
  assert.deepEqual(await checkedOutIn(s.repo, 'main'), [s.repo]);
  await assert.rejects(
    releaseAsync({ repo: ws.base, branch: 'pb-2-y', base: 'main', remote: 'origin', push: false, staging: '', detached: true, ticket: { id: 'PB-2', title: 'y' }, rebuild: null }),
    /checked out in .*owner.*does not move it/,
  );
  assert.equal(sh(s.repo, 'rev-parse', 'main'), main);
});

test('a branch checked out in the owner\'s folder cannot be taken by the runner, and says so', async (t) => {
  const s = setup(t);
  const ws = await ensureWorkspace('pb', s.cfg, s.wsRoot);
  const err = await gitIn(ws.work).git(['checkout', 'mine']).then(() => null, (e) => e);
  assert.ok(err, 'git refuses');
  assert.match(branchInUse(err, 'mine'), /`mine` is checked out in .*owner/);
  assert.equal(branchInUse(new Error('something else'), 'x'), null);
});

test('taking the base into a ticket branch in a child process: conflicts come back with the files', async (t) => {
  const s = setup(t);
  const ws = await ensureWorkspace('pb', s.cfg, s.wsRoot);
  sh(ws.work, 'checkout', '-qb', 'pb-3', 'main');
  put(ws.work, 'a.txt', 'ticket\n');
  sh(ws.work, 'commit', '-qam', 'PB-3');
  sh(ws.base, 'checkout', '-q', '--detach', 'main');
  put(ws.base, 'a.txt', 'base moved\n');
  sh(ws.base, 'commit', '-qam', 'base');
  sh(ws.base, 'update-ref', 'refs/heads/main', 'HEAD');
  const err = await mergeAsync({ repo: ws.work, ref: 'main', message: 'Merge main into pb-3', rebuild: null }).then(() => null, (e) => e);
  assert.match(err.message, /Merge conflict in: a.txt/);
  assert.deepEqual(err.conflicts, ['a.txt']);
  assert.equal(sh(ws.work, 'status', '--porcelain'), '', 'left as it was');
});

test('run: stdout, a failing command, a missing binary and a timeout each settle once', async () => {
  assert.equal(await run('bash', ['-c', 'echo hi; echo oops >&2']), 'hi');
  await assert.rejects(run('bash', ['-c', 'echo bad >&2; exit 3']), (e) => e.code === 3 && /bad/.test(e.message));
  await assert.rejects(run('/no/such/agent-binary', []), (e) => e.code === 'ENOENT');
  await assert.rejects(run('sleep', ['5'], { timeout: 200 }), /timed out/);
  assert.equal(await run('cat', [], { input: 'from stdin' }), 'from stdin');
  assert.equal(resolveBin('/no/such/thing'), null);
  assert.equal(resolveBin('bash')?.endsWith('/bash'), true);
});

test('env files: quotes, digits, export, and comments', () => {
  assert.deepEqual(parseEnv('A=1\nexport B_2="two words"\nC=\'x\'\n# D=no\nlower=ok\nE = spaced \n'), { A: '1', B_2: 'two words', C: 'x', lower: 'ok', E: 'spaced' });
});
