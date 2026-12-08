import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elmeProject, normalizeProject, repoOf, baseOf, kindBuilder, prefKey } from './projects.mjs';

test('elme project keeps the runner settings it had before projects', () => {
  const p = elmeProject({ REPO_DIR: '/x/elme-hyva', PUSH_ON_MERGE: '1', STAGING_BRANCH: 'staging' });
  const r = p.repos[0];
  assert.equal(r.path, '/x/elme-hyva');
  assert.equal(r.mode, 'inplace');
  assert.equal(r.baseBranch, 'production');
  assert.equal(r.pushOnMerge, true);
  assert.equal(r.stagingBranch, 'staging');
  assert.equal(r.preflight.dockerContainer, 'elme_php');
  assert.match(r.rebuildOnConflict.file, /Elme\/default\/web\/css\/styles\.css$/);
  assert.equal(p.agentsDir, '/x/elme-hyva/.claude/agents');
  assert.equal(elmeProject({}).repos[0].pushOnMerge, false);
  // Normalizing the stored project changes nothing the runner reads.
  assert.deepEqual(normalizeProject(p).repos, p.repos);
});

test('normalizeProject: shape checks and defaults', () => {
  assert.throws(() => normalizeProject({ id: 'Price Board', name: 'x' }), /Project id/);
  assert.throws(() => normalizeProject({ id: 'pb', name: '' }), /name is required/);
  assert.throws(() => normalizeProject({ id: 'pb', name: 'PB', repos: [{ key: 'a', path: 'rel/path' }] }), /absolute/);
  assert.throws(() => normalizeProject({ id: 'pb', name: 'PB', repos: [{ key: 'a', path: '/a', baseBranch: 'x..y' }] }), /base branch/);
  assert.throws(() => normalizeProject({ id: 'pb', name: 'PB', kinds: ['FE', 'fe'] }), /differ/);
  const p = normalizeProject({
    id: 'price-board', name: 'Price Board', kinds: ['FE', 'BE', { id: 'm2', builder: 'be' }],
    repos: [{ key: 'pb', path: '/r/pb', stagingBranch: 'staging' }, { key: 'm2', path: '/r/m2', baseBranch: 'production', mode: 'worktree' }],
    theme: { preset: 'navy-red', accent: 'red', mark: 'PB!' },
  });
  assert.deepEqual(p.kinds.map((k) => `${k.id}:${k.builder}`), ['FE:fe', 'BE:be', 'M2:be']);
  assert.equal(p.repos[0].mode, 'worktree');
  assert.equal(p.repos[0].baseBranch, 'main');
  assert.equal(p.repos[0].pushOnMerge, false);
  assert.equal(p.repos[0].stagingBranch, '', 'no staging without push');
  assert.equal(p.defaultRepo, 'pb');
  assert.equal(p.theme.accent, undefined, 'only #rrggbb accents');
  assert.equal(p.theme.mark, 'PB');
  assert.ok(p.roles.includes('qa'));
});

test('repo and base of a ticket', () => {
  const p = normalizeProject({ id: 'pb', name: 'PB', repos: [{ key: 'pb', path: '/a' }, { key: 'm2', path: '/b', baseBranch: 'production' }], defaultRepo: 'pb' });
  assert.equal(repoOf(p, {}).key, 'pb');
  assert.equal(repoOf(p, { repo: 'm2' }).key, 'm2');
  assert.equal(baseOf(p, { repo: 'm2' }), 'production');
  assert.equal(baseOf(p, { repo: 'm2', baseBranch: 'master' }), 'master', 'the snapshot wins');
  assert.equal(kindBuilder(p, 'UX'), null);
  assert.equal(prefKey('pb', 'view'), 'board-pb-view');
});
