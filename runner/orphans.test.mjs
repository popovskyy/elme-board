// Runs left "running" by a reboot or a crash. The board here is a stand-in with the same two routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeOrphanRuns } from './orphans.mjs';

function board(runs, { down = false, broken = [] } = {}) {
  const store = Object.fromEntries(runs.map((r) => [r.id, { ...r }]));
  const api = async (url, { method = 'GET', body } = {}) => {
    if (down) throw new Error('fetch failed');
    // Like the real board, the list carries only the last lines of each run.
    if (url === '/api/board') return { runs: Object.fromEntries(Object.entries(store).map(([k, r]) => [k, { ...r, lastLines: r.lastLines.slice(-2) }])) };
    const id = url.replace('/api/runs/', '');
    if (broken.includes(id)) throw new Error(`PATCH ${url}: 500`);
    if (method === 'PATCH') Object.assign(store[id], body);
    return { ...store[id] };
  };
  return { api, store };
}
const run = (over) => ({ id: 'r1', ticketId: 'FE-1', status: 'running', startedAt: 1000, lastLines: ['a', 'b', 'c'], ...over });

test('a running run is closed at its last sign of life, with its output kept', async () => {
  const b = board([run({ seenAt: 5000 })]);
  assert.deepEqual(await closeOrphanRuns(b.api, { now: () => 90_000 }), ['FE-1']);
  assert.equal(b.store.r1.status, 'stopped');
  assert.equal(b.store.r1.endedAt, 5000);
  assert.deepEqual(b.store.r1.lastLines.slice(0, 3), ['a', 'b', 'c']);
  assert.match(b.store.r1.lastLines.at(-1), /closed when the runner started/i);
});

test('without a sign of life the run ends now', async () => {
  const b = board([run()]);
  await closeOrphanRuns(b.api, { now: () => 90_000 });
  assert.equal(b.store.r1.endedAt, 90_000);
});

test('finished runs are left alone', async () => {
  const finished = ['done', 'failed', 'stopped'].map((status, i) => run({ id: `r${i}`, status, endedAt: 2000 }));
  const b = board(finished);
  assert.deepEqual(await closeOrphanRuns(b.api), []);
  assert.deepEqual(Object.values(b.store), finished);
});

test('board not answering: throws, so the runner tries again before it starts anything', async () => {
  await assert.rejects(closeOrphanRuns(board([run()], { down: true }).api), /fetch failed/);
});

test('one run that cannot be saved does not keep the runner from working', async () => {
  const b = board([run(), run({ id: 'r2', ticketId: 'FE-2' })], { broken: ['r1'] });
  const warnings = [];
  assert.deepEqual(await closeOrphanRuns(b.api, { warn: (w) => warnings.push(w) }), ['FE-2']);
  assert.equal(b.store.r2.status, 'stopped');
  assert.match(String(warnings[0]), /FE-1/);
});
