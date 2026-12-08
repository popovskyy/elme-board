// Board → Plane: what a work item looks like, and how sending creates, updates and recovers. Plane is a stand-in here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mdToHtml, shortText, qaBlock, planeItem, sendToPlane, planeClient, externalId } from './plane.mjs';

const PP = '93ccd1af-c8d4-418c-903a-85f306f43fbe';
const cfg = { url: 'https://plane.test', workspace: 'ws', key: 'k' };
const project = { id: 'elme', name: 'Elme' };
const ticket = (over) => ({ id: 'FE-7', title: 'Sticky add to cart', scope: 'Show a sticky add-to-cart bar on PDP when the main button scrolls out of view.\n\nAgent notes: use Alpine, check `x-intersect`, keep CLS 0.', ref: 'Luma PDP', qa: ['bar shows', 'no CLS'], deps: ['FE-1'], ...over });

/** A Plane with one project; records every call. */
function fakePlane({ conflictFor = null } = {}) {
  const items = new Map();
  const calls = [];
  let seq = 10;
  const json = (status, data) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => data });
  const fetch = async (url, { method, body }) => {
    const path = url.replace('https://plane.test/api/v1/workspaces/ws', '');
    calls.push(`${method} ${path}`);
    const b = body ? JSON.parse(body) : null;
    if (path === `/projects/${PP}/`) return json(200, { id: PP, identifier: 'ELMEHYVA' });
    const m = path.match(/work-items\/([^/]+)\/$/);
    if (method === 'GET' && m) return items.has(m[1]) ? json(200, items.get(m[1])) : json(404, { error: 'not found' });
    if (method === 'PATCH' && m) { const it = { ...items.get(m[1]), ...b }; items.set(m[1], it); return json(200, it); }
    if (method === 'POST') {
      if (conflictFor && b.external_id === conflictFor.ext) return json(409, { error: 'Issue with the same external id and external source already exists', id: conflictFor.id });
      const id = `0000000${++seq}-0000-4000-8000-000000000000`.slice(-36).replace(/^.{8}/, `aaaaaa${seq}`);
      const it = { id, sequence_id: seq, ...b };
      items.set(id, it);
      return json(201, it);
    }
    return json(500, { error: `unexpected ${method} ${path}` });
  };
  return { fetch, items, calls };
}

test('the description is the QA note: branch, the short scope as the change log, the QA items as steps', () => {
  assert.equal(shortText(ticket()), 'Show a sticky add-to-cart bar on PDP when the main button scrolls out of view.');
  const t = ticket({ branch: 'fe-07-sticky-cart' });
  assert.equal(qaBlock(t), [
    'Dev Branch: fe-07-sticky-cart',
    '',
    'Change log',
    '- Show a sticky add-to-cart bar on PDP when the main button scrolls out of view.',
    '',
    'Steps For QA',
    '1) bar shows',
    '2) no CLS',
  ].join('\n'));
  const item = planeItem(t, project);
  assert.deepEqual(Object.keys(item).sort(), ['description_html', 'external_id', 'external_source', 'name']);
  assert.equal(item.name, 'Sticky add to cart');
  assert.equal(item.description_html, '<p>Dev Branch: fe-07-sticky-cart</p><p>Change log</p><ul><li><p>Show a sticky add-to-cart bar on PDP when the main button scrolls out of view.</p></li></ul><p>Steps For QA</p><ol><li><p>bar shows</p></li><li><p>no CLS</p></li></ol>');
  assert.doesNotMatch(item.description_html, /Agent notes|Luma|FE-1/);
  assert.equal(item.external_id, externalId('elme', 'FE-7'));
});

test('QA note: a part with nothing in it is left out; the QA agent\'s change log and steps win', () => {
  assert.equal(qaBlock(ticket({ qa: [] })), 'Change log\n- Show a sticky add-to-cart bar on PDP when the main button scrolls out of view.');
  assert.equal(qaBlock({ id: 'UX-1', scope: '', ref: '', qa: ['  ', 'looks\nright'] }), 'Steps For QA\n1) looks right');
  assert.equal(qaBlock({ id: 'UX-2' }), '');
  const written = 'Change log\n- PDP shows a sticky add-to-cart bar.\n\nSteps For QA\n1) Elme, any PDP: scroll past Add to Cart. Expected: the bar slides in.';
  assert.equal(qaBlock(ticket({ branch: 'fe-07', changelog: `${written}\n` })), `Dev Branch: fe-07\n\n${written}`);
});

test('long scope is cut at a sentence end; no scope falls back to ref; edits win', () => {
  const long = `${'Word '.repeat(50).trim()}. ${'More '.repeat(80)}`;
  const s = shortText({ scope: long });
  assert.ok(s.length <= 400 && s.endsWith('Word.'), s.slice(-20));
  assert.equal(shortText({ scope: '', ref: 'See the Figma frame.' }), 'See the Figma frame.');
  assert.equal(shortText({ scope: '- first bullet\n- second' }), 'first bullet - second');
  const item = planeItem(ticket(), project, { name: '  Sticky bar ', description: 'One line.' });
  assert.equal(item.name, 'Sticky bar');
  assert.equal(item.description_html, '<p>One line.</p>');
  assert.equal(planeItem(ticket(), project, { description: '' }).description_html, '<p></p>');
});

test('markdown: escaped, code, bold, lists', () => {
  assert.equal(mdToHtml('a <b> `x` **y**\n- one\n- two'), '<p>a &lt;b&gt; <code>x</code> <strong>y</strong></p><ul><li><p>one</p></li><li><p>two</p></li></ul>');
});

test('send: creates once, then updates the same item; only title and description go', async () => {
  const pl = fakePlane();
  const client = planeClient(cfg, { fetch: pl.fetch });
  const [r] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket()], now: () => 5 });
  assert.equal(r.action, 'create');
  assert.equal(r.plane.key, 'ELMEHYVA-11');
  assert.equal(r.plane.url, 'https://plane.test/ws/browse/ELMEHYVA-11/');
  assert.equal(r.plane.projectId, PP);
  const created = pl.items.get(r.plane.id);
  assert.equal(created.state, undefined);
  assert.equal(created.labels, undefined);
  const [again] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ title: 'Sticky bar', plane: r.plane })] });
  assert.equal(again.action, 'update');
  assert.equal(again.plane.id, r.plane.id);
  assert.equal(pl.items.size, 1);
  assert.equal(pl.items.get(r.plane.id).name, 'Sticky bar');
});

test('send: the board lost the id, Plane answers 409 with it, the item is updated instead of duplicated', async () => {
  const id = 'bbbbbbbb-0000-4000-8000-000000000001';
  const pl = fakePlane({ conflictFor: { ext: 'elme:FE-7', id } });
  pl.items.set(id, { id, sequence_id: 3, name: 'old' });
  const [r] = await sendToPlane(planeClient(cfg, { fetch: pl.fetch }), cfg, { planeProjectId: PP, project, tickets: [ticket()] });
  assert.equal(r.action, 'update');
  assert.equal(r.plane.key, 'ELMEHYVA-3');
  assert.equal(pl.items.get(id).name, 'Sticky add to cart');
});

test('send: an item deleted in Plane is created again; dry run writes nothing; one failure does not stop the rest', async () => {
  const pl = fakePlane();
  const client = planeClient(cfg, { fetch: pl.fetch });
  const gone = { id: 'cccccccc-0000-4000-8000-000000000001', projectId: PP };
  const dry = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ plane: gone }), ticket({ id: 'FE-8' })], dryRun: true });
  assert.deepEqual(dry.map((x) => x.action), ['create', 'create']);
  assert.equal(pl.calls.filter((c) => !c.startsWith('GET')).length, 0);
  const res = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ plane: gone }), ticket({ id: 'FE-9', title: '' , scope: '' })] });
  assert.equal(res[0].action, 'create');
  assert.ok(res[1].plane, 'an empty ticket still goes, with its id as the name');
  assert.equal(pl.items.get(res[1].plane.id).name, 'FE-9');
});

test('no key, no link: readable errors', async () => {
  assert.throws(() => planeClient({ ...cfg, key: '' }), /PLANE_API_KEY/);
  await assert.rejects(sendToPlane(planeClient(cfg, { fetch: async () => ({}) }), cfg, { planeProjectId: '', project, tickets: [] }), /not linked/);
});

test('429: waits and tries again', async () => {
  let n = 0;
  const waits = [];
  const fetch = async () => (++n === 1
    ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) }
    : { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ results: [{ id: PP }] }) });
  const c = planeClient(cfg, { fetch, sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(await c.projects(), [{ id: PP }]);
  assert.equal(waits.length, 1);
});

test('sending again keeps a hand-written description, sends only what changed, and skips an unchanged item', async () => {
  const pl = fakePlane();
  const client = planeClient(cfg, { fetch: pl.fetch });
  const [first] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ scope: '' })], edits: { 'FE-7': { description: 'Written by Roman.' } } });
  assert.deepEqual(first.plane.sent, { name: 'Sticky add to cart', description: 'Written by Roman.', title: 'Sticky add to cart', text: qaBlock(ticket({ scope: '' })) });
  pl.calls.length = 0;
  // Bulk send later, no edits: nothing changed, nothing written (the team's edits in Plane stay too).
  const [same] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ scope: '', plane: first.plane })] });
  assert.equal(same.action, 'unchanged');
  assert.equal(pl.calls.filter((c) => c.startsWith('PATCH')).length, 0);
  assert.match(pl.items.get(first.plane.id).description_html, /Written by Roman/);
  // A new title on the board: only the name goes.
  let patched = null;
  const spy = planeClient(cfg, { fetch: async (url, init) => { if (init.method === 'PATCH') patched = JSON.parse(init.body); return pl.fetch(url, init); } });
  const [renamed] = await sendToPlane(spy, cfg, { planeProjectId: PP, project, tickets: [ticket({ title: 'Sticky bar', scope: '', plane: first.plane })] });
  assert.equal(renamed.action, 'update');
  assert.deepEqual(Object.keys(patched), ['name']);
  assert.equal(renamed.plane.sent.description, 'Written by Roman.');
});

test('a changed scope on the board replaces the old short description; an unchanged one keeps the edited text', async () => {
  const pl = fakePlane();
  const client = planeClient(cfg, { fetch: pl.fetch });
  const [first] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket()], edits: { 'FE-7': { description: 'Short, by hand.' } } });
  const [kept] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ plane: first.plane })] });
  assert.equal(kept.action, 'unchanged');
  const [moved] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ scope: 'Now a sticky bar on PLP too.', plane: first.plane })] });
  assert.equal(moved.action, 'update');
  assert.equal(moved.description, qaBlock(ticket({ scope: 'Now a sticky bar on PLP too.' })));
  // The QA agent's note arriving later counts as a change too.
  const [checked] = await sendToPlane(client, cfg, { planeProjectId: PP, project, tickets: [ticket({ scope: 'Now a sticky bar on PLP too.', changelog: 'Change log\n- Sticky bar on PLP.', plane: moved.plane })] });
  assert.equal(checked.action, 'update');
  assert.equal(checked.description, 'Change log\n- Sticky bar on PLP.');
});
