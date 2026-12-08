#!/usr/bin/env node
// Checks the project scoping of the API against a DEV board (never the live one):
//   node scripts/api-smoke.mjs http://127.0.0.1:4410 /path/to/a/git/repo
// Creates a project "smoke-<time>" and tickets in it; a dev database only.
import assert from 'node:assert/strict';

const [base = 'http://127.0.0.1:4410', repo] = process.argv.slice(2);
if (/:4400\b/.test(base)) { console.error('api-smoke: refusing to touch the live board on :4400'); process.exit(1); }
if (!repo) { console.error('Usage: api-smoke <dev board url> <git repo with a main branch>'); process.exit(1); }

const api = async (path, init = {}) => {
  const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(process.env.BOARD_TOKEN ? { authorization: `Bearer ${process.env.BOARD_TOKEN}` } : {}) } });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};
const ok = async (path, init) => { const r = await api(path, init); assert.ok(r.status < 300, `${init?.method || 'GET'} ${path}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const post = (body, method = 'POST') => ({ method, body: JSON.stringify(body) });

const id = `smoke-${Date.now().toString(36)}`;
const elmeBefore = await ok('/api/board');
const elmeIds = Object.keys(elmeBefore.tickets);

// Bad repo path is refused, a good one is saved.
assert.equal((await api('/api/projects', post({ id, name: 'Smoke', repos: [{ key: 'x', path: '/nope/nope' }] }))).status, 400);
const p = await ok('/api/projects', post({ id, name: 'Smoke', kinds: ['FE', 'BE'], repos: [{ key: 'app', path: repo, baseBranch: 'main' }] }));
assert.equal(p.id, id);
assert.equal((await api('/api/projects', post({ id, name: 'Again' }))).status, 409, 'same id twice');

// First FE ticket of a new project is FE-01, even though Elme has FE-01 too.
const t = await ok(`/api/tickets?project=${id}`, post({ title: 'Smoke ticket', kind: 'FE', epic: 'Smoke', qa: ['a'], deps: [] }));
assert.equal(t.id, 'FE-01');
assert.equal((await api(`/api/tickets?project=${id}`, post({ title: 'x', kind: 'UX', epic: 'S' }))).status, 400, 'UX is not a kind of this project');
assert.equal((await api(`/api/tickets?project=${id}`, post({ title: 'x', kind: 'FE', epic: 'S', repo: 'nope' }))).status, 400, 'unknown repo');

// Each board sees only its own tickets.
const pb = await ok(`/api/board?project=${id}`);
assert.deepEqual(Object.keys(pb.tickets), ['FE-01']);
assert.equal(pb.project.id, id);
const elme = await ok('/api/board');
assert.equal(Object.keys(elme.tickets).length, elmeIds.length, 'Elme did not get the new ticket');
if (elme.tickets['FE-01']) assert.notEqual(elme.tickets['FE-01'].title, 'Smoke ticket');

// Ticket, log and patch are scoped too.
await ok(`/api/log/FE-01?project=${id}`, post({ entry: { who: 'roman', kind: 'note', text: 'smoke' } }));
assert.equal((await ok(`/api/log/FE-01?project=${id}`)).entries.at(-1).text, 'smoke');
const patched = await ok(`/api/tickets/FE-01?project=${id}`, post({ patch: { title: 'Smoke ticket 2' }, ifVersion: 1 }, 'PATCH'));
assert.equal(patched.version, 2);
assert.equal((await api(`/api/tickets/FE-01?project=${id}`, post({ patch: { title: 'x' }, ifVersion: 1 }, 'PATCH'))).status, 409);
assert.equal((await api('/api/tickets/FE-01?project=no-such')).status, 404);

// The signature changes when the project changes, and the change sticks.
const sig1 = (await ok(`/api/board?project=${id}`)).sig;
await ok(`/api/projects/${id}`, post({ patch: { subtitle: 'changed', theme: { preset: 'teal' } } }, 'PATCH'));
const after = await ok(`/api/board?project=${id}&since=${encodeURIComponent(sig1)}`);
assert.ok(!after.unchanged, 'project edit refreshes the page');
assert.equal(after.project.subtitle, 'changed');
assert.equal(after.project.repos[0].path, repo, 'repos kept when not sent');

// Runner endpoints answer per project.
const next = await ok(`/api/runner/next?project=${id}&runner=claude`);
assert.equal(next.project.id, id);
assert.equal(next.ticket, null);
const merge = await ok(`/api/runner/merge?project=${id}`);
assert.deepEqual(merge.tickets, []);

// Heartbeat: an old runner (busyWith) is Elme's slot; a new one sends slots and the limit.
await ok('/api/runner/heartbeat', post({ host: 'smoke', busyWith: 'FE-104' }));
let st = (await ok('/api/runner/heartbeat')).status;
assert.equal(st.slots.elme, 'FE-104');
await ok('/api/runner/heartbeat', post({ host: 'smoke', slots: { elme: null, [id]: 'FE-01' }, limitedUntil: { claude: 123 } }));
st = (await ok(`/api/board?project=${id}`)).runnerStatus;
assert.equal(st.slots[id], 'FE-01');
assert.equal(st.busyWith, null);
assert.equal(st.limitedUntil.claude, 123);
await ok('/api/runner/heartbeat', post({ host: 'smoke', slots: {} }));

// Digest and stats are the project's own.
const dg = await ok(`/api/digest?project=${id}&date=${new Date().toISOString().slice(0, 10)}`);
assert.match(dg.text.en.full, /^Smoke, update for/);
assert.deepEqual((await ok(`/api/stats?project=${id}`)).runs, []);

console.log(`api-smoke: all checks passed (project ${id})`);
