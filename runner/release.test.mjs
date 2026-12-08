// Done on the board: ticket -> production -> push -> staging. Real git in throwaway repositories, with their own "origin".
// The stand-in build turns every line of src/*.txt into a class of one minified css line, like Tailwind does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { releaseTicket, releaseNote, mergeRebuilding } from './release.mjs';

// The personal git settings of the PC (hooksPath, signing, merge tools) must not change what the tests see.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const CSS = 'web/styles.css';
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const put = (repo, file, text) => { mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); writeFileSync(path.join(repo, file), text); };
const read = (repo, file) => readFileSync(path.join(repo, file), 'utf8');
const build = (repo) => {
  const names = readdirSync(path.join(repo, 'src')).sort().flatMap((f) => read(repo, `src/${f}`).split('\n').filter(Boolean));
  put(repo, CSS, `${names.map((n) => `.${n}{display:block}`).join('')}\n`);
};
const commit = (repo, message, files) => {
  for (const [file, text] of Object.entries(files)) put(repo, file, text);
  if (Object.keys(files).some((f) => f.startsWith('src/'))) build(repo);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', message);
};

/** A shop repo with production and staging on its origin, plus a "colleague" clone of the same origin. */
function setup(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'pc');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', repo]);
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) sh(repo, 'config', k, v);
  sh(repo, 'checkout', '-qb', 'production');
  commit(repo, 'start', { 'src/base.txt': 'base\n', 'notes.txt': 'one\n' });
  sh(repo, 'remote', 'add', 'origin', origin);
  sh(repo, 'push', '-q', 'origin', 'production', 'production:staging');
  sh(repo, 'fetch', '-q', 'origin');
  const colleague = path.join(root, 'colleague');
  execFileSync('git', ['clone', '-q', origin, colleague], { stdio: 'ignore' });
  for (const [k, v] of [['user.name', 'Colleague'], ['user.email', 'colleague@example.invalid']]) sh(colleague, 'config', k, v);
  const remoteSha = (branch) => sh(origin, 'rev-parse', `refs/heads/${branch}`);
  const ticketBranch = (name, files) => { sh(repo, 'checkout', '-qb', name, 'production'); commit(repo, `${name} work`, files); sh(repo, 'checkout', '-q', 'production'); };
  const colleaguePush = (branch, message, files) => { sh(colleague, 'fetch', '-q', 'origin'); sh(colleague, 'checkout', '-qB', branch, `origin/${branch}`); commit(colleague, message, files); sh(colleague, 'push', '-q', 'origin', branch); };
  const run = (over = {}) => releaseTicket({ repo, branch: 'fe-1-x', base: 'production', remote: 'origin', push: true, staging: 'staging', ticket: { id: 'FE-1', title: 'Add x' }, rebuild: { file: CSS, run: build }, ...over });
  const clean = () => { assert.equal(sh(repo, 'status', '--porcelain'), '', 'working tree is clean'); assert.equal(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'production', 'repo is left on the base branch'); };
  return { origin, repo, colleague, remoteSha, ticketBranch, colleaguePush, run, clean };
}

test('push off: merges into the local base only and sends nothing anywhere', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const before = [s.remoteSha('production'), s.remoteSha('staging')];
  const r = s.run({ push: false });
  assert.equal(sh(s.repo, 'log', '-1', '--format=%s'), 'Merge FE-1: Add x');
  assert.equal(r.merged, sh(s.repo, 'rev-parse', 'production'));
  assert.equal(r.pushed, false);
  assert.equal(r.staging.state, 'off');
  assert.equal(r.error, null);
  assert.deepEqual([s.remoteSha('production'), s.remoteSha('staging')], before);
  s.clean();
});

test('pushes the base and fast-forwards staging to it', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const r = s.run();
  assert.equal(r.pushed, true);
  assert.equal(r.staging.state, 'updated');
  assert.equal(r.staging.how, 'fast-forward');
  assert.equal(s.remoteSha('production'), r.merged);
  assert.equal(s.remoteSha('staging'), r.merged);
  assert.equal(r.error, null);
  s.clean();
});

test('no staging branch configured: production is pushed, staging is not touched', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const before = s.remoteSha('staging');
  const r = s.run({ staging: '' });
  assert.equal(r.staging.state, 'off');
  assert.equal(s.remoteSha('production'), r.merged);
  assert.equal(s.remoteSha('staging'), before);
});

test('the colleague has commits on staging: they are kept, and do not reach production', (t) => {
  const s = setup(t);
  s.colleaguePush('staging', 'colleague: pipeline', { 'pipeline.yml': 'deploy\n' });
  const theirs = s.remoteSha('staging');
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const r = s.run();
  assert.equal(r.staging.how, 'merge');
  sh(s.origin, 'merge-base', '--is-ancestor', theirs, 'staging');
  sh(s.origin, 'merge-base', '--is-ancestor', r.merged, 'staging');
  assert.equal(s.remoteSha('production'), r.merged);
  assert.throws(() => sh(s.origin, 'merge-base', '--is-ancestor', theirs, 'production'));
  assert.equal(r.error, null);
  s.clean();
});

test('only the built css conflicts: it is rebuilt from the merged sources', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  commit(s.repo, 'other ticket already on production', { 'src/other.txt': 'other\n' });
  sh(s.repo, 'push', '-q', 'origin', 'production');
  const r = s.run();
  assert.equal(read(s.repo, CSS), '.base{display:block}.other{display:block}.x{display:block}\n');
  assert.deepEqual(r.rebuilt, ['production']);
  assert.equal(sh(s.repo, 'log', '-1', '--format=%s'), 'Merge FE-1: Add x');
  assert.equal(s.remoteSha('production'), r.merged);
  assert.equal(s.remoteSha('staging'), r.merged);
  s.clean();
});

test('a conflict in any other file stops everything, even if the css conflicts too', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n', 'notes.txt': 'ticket\n' });
  commit(s.repo, 'other work', { 'src/other.txt': 'other\n', 'notes.txt': 'production\n' });
  sh(s.repo, 'push', '-q', 'origin', 'production');
  const before = [sh(s.repo, 'rev-parse', 'production'), s.remoteSha('production'), s.remoteSha('staging')];
  assert.throws(() => s.run(), /notes\.txt/);
  assert.deepEqual([sh(s.repo, 'rev-parse', 'production'), s.remoteSha('production'), s.remoteSha('staging')], before);
  s.clean();
});

test('a rebuild that loses a class both sides had is refused', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  commit(s.repo, 'other work', { 'src/other.txt': 'other\n' });
  sh(s.repo, 'push', '-q', 'origin', 'production');
  const before = sh(s.repo, 'rev-parse', 'production');
  const broken = (repo) => put(repo, CSS, '.x{display:block}.other{display:block}\n'); // "base" is gone
  assert.throws(() => s.run({ rebuild: { file: CSS, run: broken } }), /base/);
  assert.equal(sh(s.repo, 'rev-parse', 'production'), before);
  s.clean();
});

test('a failing build stops the merge and leaves the repo clean', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  commit(s.repo, 'other work', { 'src/other.txt': 'other\n' });
  sh(s.repo, 'push', '-q', 'origin', 'production');
  const before = sh(s.repo, 'rev-parse', 'production');
  assert.throws(() => s.run({ rebuild: { file: CSS, run: () => { throw new Error('tailwind crashed'); } } }), /tailwind crashed/);
  assert.equal(sh(s.repo, 'rev-parse', 'production'), before);
  s.clean();
});

test('push refused: staging is not touched, and pressing Done again finishes the job', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const hook = path.join(s.origin, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "no pushes now" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const before = s.remoteSha('staging');
  const first = s.run();
  assert.equal(first.pushed, false);
  assert.match(first.error, /push of production failed/i);
  assert.equal(first.staging.state, 'skipped');
  assert.equal(s.remoteSha('staging'), before);
  s.clean();
  rmSync(hook);
  const again = s.run();
  assert.equal(again.error, null);
  assert.equal(again.merged, first.merged, 'no second merge commit');
  assert.equal(s.remoteSha('production'), first.merged);
  assert.equal(s.remoteSha('staging'), first.merged);
});

test('staging conflicts with production: production is out, staging stays as it was', (t) => {
  const s = setup(t);
  s.colleaguePush('staging', 'colleague edits notes', { 'notes.txt': 'staging only\n' });
  const theirs = s.remoteSha('staging');
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n', 'notes.txt': 'ticket\n' });
  const r = s.run();
  assert.equal(r.pushed, true);
  assert.equal(s.remoteSha('production'), r.merged);
  assert.equal(r.staging.state, 'failed');
  assert.match(r.error, /staging.*notes\.txt/is);
  assert.equal(s.remoteSha('staging'), theirs);
  s.clean();
});

test('no staging branch on the server: reported, nothing is created', (t) => {
  const s = setup(t);
  sh(s.repo, 'push', '-q', 'origin', ':staging');
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  const r = s.run();
  assert.equal(r.staging.state, 'failed');
  assert.match(r.error, /staging/);
  assert.throws(() => s.remoteSha('staging'));
});

test('the base has an unpushed commit that is not this ticket: nothing is merged or published', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  commit(s.repo, 'half-finished local work', { 'notes.txt': 'private draft\n' });
  const before = [sh(s.repo, 'rev-parse', 'production'), s.remoteSha('production')];
  assert.throws(() => s.run(), /half-finished local work/);
  assert.deepEqual([sh(s.repo, 'rev-parse', 'production'), s.remoteSha('production')], before);
});

test('takes the colleague\'s new production commits before merging', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  s.colleaguePush('production', 'colleague on production', { 'theirs.txt': 'hi\n' });
  const theirs = s.remoteSha('production');
  const r = s.run();
  sh(s.origin, 'merge-base', '--is-ancestor', theirs, 'production');
  assert.equal(s.remoteSha('production'), r.merged);
  assert.equal(s.remoteSha('staging'), r.merged);
});

test('refuses a dirty working tree, a missing branch and a branch with no common history', (t) => {
  const s = setup(t);
  s.ticketBranch('fe-1-x', { 'src/x.txt': 'x\n' });
  put(s.repo, 'notes.txt', 'not committed\n');
  assert.throws(() => s.run(), /uncommitted/i);
  sh(s.repo, 'checkout', '-q', '--', 'notes.txt');
  assert.throws(() => s.run({ branch: 'fe-9-gone' }), /not found/i);
  sh(s.repo, 'checkout', '-q', '--orphan', 'fe-1-old');
  sh(s.repo, 'commit', '-qm', 'unrelated');
  sh(s.repo, 'checkout', '-q', 'production');
  assert.throws(() => s.run({ branch: 'fe-1-old' }), /no common history/i);
});

const outcome = (over = {}) => ({ merged: 'a'.repeat(40), pushed: true, staging: { state: 'updated', how: 'fast-forward', sha: 'a'.repeat(40) }, rebuilt: [], error: null, ...over });
const where = { branch: 'fe-1-x', base: 'production', remote: 'origin', staging: 'staging' };

test('note, push off: says nothing was sent', () => {
  const note = releaseNote(outcome({ pushed: false, staging: { state: 'off' } }), { ...where, push: false });
  assert.match(note, /Merged `fe-1-x` into `production` on the PC/);
  assert.match(note, /auto-push is off/i);
  assert.doesNotMatch(note, /deploy/i);
});

test('note, staging updated: says a deploy starts and that a push does not prove it worked', () => {
  const note = releaseNote(outcome(), { ...where, push: true });
  assert.match(note, /pushed `origin\/production`/);
  assert.match(note, /`origin\/staging` is updated/);
  assert.match(note, /starts the server deploy/);
  assert.match(note, /not proof/);
});

test('note, no staging configured: no talk of a deploy', () => {
  const note = releaseNote(outcome({ staging: { state: 'off' } }), { ...where, push: true, staging: '' });
  assert.match(note, /pushed `origin\/production`/);
  assert.doesNotMatch(note, /deploy/i);
});

test('note, rebuilt css is mentioned', () => {
  assert.match(releaseNote(outcome({ rebuilt: ['production'] }), { ...where, push: true }), /styles\.css.*built again/is);
});

test('note, something did not reach the server: the reason and what to press', () => {
  const note = releaseNote(outcome({ staging: { state: 'failed' }, error: 'production is merged and pushed, but staging was not updated:\nMerge conflict in: notes.txt' }), { ...where, push: true });
  assert.match(note, /Merge conflict in: notes\.txt/);
  assert.match(note, /Retry merge/);
  assert.doesNotMatch(note, /starts the server deploy/);
});

test('note, staging already had the merge: nothing new was pushed there, so no deploy is announced', () => {
  const note = releaseNote(outcome({ staging: { state: 'updated', how: 'already there', sha: 'a'.repeat(40) } }), { ...where, push: true });
  assert.match(note, /`origin\/staging` already had it/);
  assert.doesNotMatch(note, /starts the server deploy/);
});

// The same merge in the other direction: before an agent starts, the runner takes the base into the ticket branch.
function staleBranch(t, ticketFiles, baseFiles) {
  const s = setup(t);
  s.ticketBranch('fe-1-x', ticketFiles);
  commit(s.repo, 'another ticket landed', baseFiles);
  const base = sh(s.repo, 'rev-parse', 'production');
  sh(s.repo, 'checkout', '-q', 'fe-1-x');
  const tip = sh(s.repo, 'rev-parse', 'HEAD');
  const update = () => mergeRebuilding({ repo: s.repo, ref: 'production', message: 'Merge production into fe-1-x', rebuild: { file: CSS, run: build } });
  const untouchedBase = () => assert.equal(sh(s.repo, 'rev-parse', 'production'), base);
  const onTicket = () => { assert.equal(sh(s.repo, 'status', '--porcelain'), '', 'working tree is clean'); assert.equal(sh(s.repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fe-1-x'); };
  return { ...s, tip, update, untouchedBase, onTicket };
}

test('updating a ticket branch: a conflict in the built css alone is rebuilt', (t) => {
  const s = staleBranch(t, { 'src/x.txt': 'x\n' }, { 'src/other.txt': 'other\n' });
  assert.deepEqual(s.update(), { rebuilt: true });
  assert.equal(read(s.repo, CSS), '.base{display:block}.other{display:block}.x{display:block}\n');
  assert.equal(sh(s.repo, 'log', '-1', '--format=%s'), 'Merge production into fe-1-x');
  s.untouchedBase();
  s.onTicket();
});

test('updating a ticket branch: no conflict is a plain merge', (t) => {
  const s = staleBranch(t, { 'ticket.txt': 'a\n' }, { 'base.txt': 'b\n' });
  assert.deepEqual(s.update(), { rebuilt: false });
  s.onTicket();
});

test('updating a ticket branch: any other conflict throws with the files and changes nothing', (t) => {
  const s = staleBranch(t, { 'src/x.txt': 'x\n', 'notes.txt': 'ticket\n' }, { 'src/other.txt': 'other\n', 'notes.txt': 'base\n' });
  assert.throws(() => s.update(), (e) => { assert.deepEqual([...e.conflicts].sort(), ['notes.txt', CSS]); return true; });
  assert.equal(sh(s.repo, 'rev-parse', 'HEAD'), s.tip);
  s.onTicket();
});

test('updating a ticket branch without commits of its own just moves it forward', (t) => {
  const s = setup(t);
  sh(s.repo, 'branch', 'fe-1-x', 'production');
  commit(s.repo, 'another ticket landed', { 'src/other.txt': 'other\n' });
  sh(s.repo, 'checkout', '-q', 'fe-1-x');
  assert.deepEqual(mergeRebuilding({ repo: s.repo, ref: 'production', message: 'unused', rebuild: { file: CSS, run: build } }), { rebuilt: false });
  assert.equal(sh(s.repo, 'rev-parse', 'HEAD'), sh(s.repo, 'rev-parse', 'production'), 'no merge commit');
});
