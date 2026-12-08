#!/usr/bin/env node
// Board CLI for agents (Claude and Cursor) and the runner. Talks to the board API.
// Env (from .env or the shell): BOARD_URL, BOARD_TOKEN, VERCEL_PROTECTION_BYPASS, BOARD_PROJECT (default elme).
// Every command works in one project: --project <id>, else BOARD_PROJECT (the runner sets it for its agents), else elme.
//
//   board show FE-02
//   board next --runner cursor
//   board take FE-02 --branch fe-02-ui-kit --runner cursor
//   board built FE-02 --commits "a1b2c3 d4e5f6" --summary summary.md
//   board qa FE-02 --verdict passed --checks '[{"i":0,"state":"passed"}]' --report report.md [--changelog changelog.md]
//   board block FE-02 --question "Which menu source, D3?"
//   board decide D3 --chosen "Snowdog Menu (native Hyvä)"
//   board log FE-02 --who fe --kind note --text "…"
//   board digest [--date 2026-11-11] [--lang uk|en] [--details]     (daily update; no date = yesterday)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assign, block, handToQa, qaPassed, qaFailed, ideasDone, ideasRestore, seoDone } from '../lib/logic.mjs';
import { loadEnv } from '../lib/env.mjs';
import { DEFAULT_PROJECT, PROJECT_ID_RE } from '../lib/projects.mjs';

loadEnv(fileURLToPath(new URL('../.env', import.meta.url)));
const BASE = (process.env.BOARD_URL || 'http://127.0.0.1:4400').replace(/\/$/, '');

const argv = process.argv.slice(2);
const cmd = argv[0];
const id = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const PROJECT = opt('project') || process.env.BOARD_PROJECT || DEFAULT_PROJECT;
if (!PROJECT_ID_RE.test(PROJECT)) { console.error(`board: bad project id "${PROJECT}"`); process.exit(1); }

try {
  await main();
} catch (e) {
  console.error(`board: ${e.message}`);
  process.exit(1);
}

async function main() {
  switch (cmd) {
    case 'show': return print(await ticket(id));
    case 'next': {
      const runner = need(opt('runner') ?? id, '--runner claude|cursor');
      const r = await api(`/api/runner/next?runner=${runner}`);
      return print(r.ticket ?? 'none');
    }
    case 'take': {
      const t = await ticket(id);
      const runner = need(opt('runner'), '--runner');
      if ((t.runner ?? 'claude') !== runner) throw new Error(`${id} is assigned to ${t.runner ?? 'claude'}, not ${runner}`);
      if (!t.waiting) throw new Error(`${id} is not waiting for an agent`);
      const patch = {};
      if (t.holder === 'fe' || t.holder === 'be') { patch.branch = need(opt('branch'), '--branch'); patch.builder = t.holder; }
      await patchTicket(t, patch);
      return appendLog(id, { who: t.holder, kind: 'log', text: `Picked up by ${runner}${patch.branch ? `, branch \`${patch.branch}\`` : ''}.` });
    }
    case 'built': {
      const t = await ticket(id);
      if (t.status !== 'in_progress') throw new Error(`${id} is ${t.status}, not in_progress`);
      const summary = file(opt('summary'));
      // Log first: if the status write fails, the report is still on the board.
      await appendLog(id, { who: t.holder, kind: 'log', text: `Done, handed to QA. Commits: ${opt('commits') || '—'}\n\n${summary}` });
      return patchTicket(t, { ...handToQa(t), changes: branchChanges(t.branch, t.baseBranch) });
    }
    case 'qa': {
      const t = await ticket(id);
      if (t.status !== 'in_qa') throw new Error(`${id} is ${t.status}, not in_qa`);
      const verdict = need(opt('verdict'), '--verdict passed|failed');
      const at = Date.now();
      const qaChecks = [...(t.qaChecks || [])];
      for (const c of JSON.parse(opt('checks') || '[]')) qaChecks[c.i] = { state: c.state, by: 'qa', at };
      let patch;
      if (verdict === 'passed') patch = qaPassed(t);
      else if (t.kind === 'UX' || !t.builder) patch = { ...qaPassed(t), qaVerdict: 'failed' };
      else patch = qaFailed(t, t.builder);
      await appendLog(id, { who: 'qa', kind: 'qa_report', text: file(opt('report')) });
      // The handover for Plane (lib/plane.mjs qaBlock): kept on the ticket, the latest QA run wins.
      const changelog = file(opt('changelog')).trim();
      return patchTicket(t, { ...patch, qaChecks, ...(changelog ? { changelog } : {}) });
    }
    case 'ideas': {
      const t = await ticket(id);
      const verdict = need(opt('verdict'), '--verdict ship|push');
      await patchTicket(t, ideasDone(t, verdict));
      return appendLog(id, { who: 'idea', kind: 'ideas', text: `Verdict: ${verdict}\n\n${file(opt('report'))}` });
    }
    case 'seo': {
      const t = await ticket(id);
      if (t.holder !== 'seo') throw new Error(`${id} is not with the SEO agent`);
      await appendLog(id, { who: 'seo', kind: 'seo', text: file(opt('report')) });
      return patchTicket(t, seoDone(t));
    }
    case 'ideas-restore': {
      const t = await ticket(id);
      await patchTicket(t, ideasRestore(t));
      return appendLog(id, { who: 'watcher', kind: 'note', text: opt('text') || 'Marketing review stopped before a verdict.' });
    }
    case 'block': {
      const t = await ticket(id);
      await patchTicket(t, block(t));
      const entry = { who: opt('who') || t.holder || 'watcher', kind: 'question', text: need(opt('question'), '--question') };
      if (opt('code')) entry.code = opt('code'); // lets the board show the right buttons
      return appendLog(id, entry);
    }
    case 'assign': { // for scripts/tests; Roman normally does this on the board
      const t = await ticket(id);
      await patchTicket(t, { ...assign(t, need(opt('to'), '--to fe|be|qa')), runner: opt('runner') ?? t.runner ?? 'claude' });
      return;
    }
    case 'decide': {
      const chosen = need(opt('chosen'), '--chosen');
      const board = await api('/api/board');
      const d = board.decisions?.[id];
      if (!d) throw new Error(`No decision ${id}`);
      const next = await api(`/api/decisions/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          patch: { status: 'decided', chosen },
          ifVersion: d.version ?? 1,
        }),
      });
      return print(next);
    }
    case 'digest': {
      const date = opt('date') ?? id;
      const d = await api(`/api/digest${date ? `?date=${date}` : ''}`);
      return print(d.text[opt('lang') === 'en' ? 'en' : 'uk'][argv.includes('--details') ? 'full' : 'short']);
    }
    case 'log':
      return appendLog(id, { who: opt('who') || 'watcher', kind: opt('kind') || 'note', text: need(opt('text'), '--text') });
    default:
      console.log('Usage: board show|next|take|built|qa|ideas|ideas-restore|seo|block|decide|log|assign|digest <ID> [options] (see header of cli/board.mjs)');
      process.exit(cmd ? 1 : 0);
  }
}

async function api(path, init = {}) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.BOARD_TOKEN) headers.authorization = `Bearer ${process.env.BOARD_TOKEN}`;
  if (process.env.VERCEL_PROTECTION_BYPASS) headers['x-vercel-protection-bypass'] = process.env.VERCEL_PROTECTION_BYPASS;
  // Every route takes ?project=; the global ones (runs, lights) ignore it.
  const url = `${BASE}${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(PROJECT)}`;
  const res = await fetch(url, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${path}: ${res.status} ${body.error || ''}`.trim());
  return body;
}
async function ticket(tid) {
  need(tid, 'ticket id');
  return api(`/api/tickets/${tid}`); // one row, not the whole board
}
function patchTicket(t, patch) {
  return api(`/api/tickets/${t.id}`, { method: 'PATCH', body: JSON.stringify({ patch, ifVersion: t.version ?? 1 }) });
}
async function appendLog(tid, entry) {
  await api(`/api/log/${tid}`, { method: 'POST', body: JSON.stringify({ entry: { at: Date.now(), ...entry } }) });
}
// Commits and changed files of the ticket branch against its base branch, shown on the board for review.
// The runner gives its agents REPO_DIR (the folder they work in) and BASE_BRANCH; the ticket's own base wins.
function branchChanges(branch, ticketBase) {
  const base = ticketBase || process.env.BASE_BRANCH || 'production';
  if (!branch || branch === 'main' || branch === base) return null;
  const repo = process.env.REPO_DIR || process.cwd();
  const git = (args) => execFileSync('git', args, { cwd: repo }).toString().trim();
  try {
    const commits = git(['log', '--oneline', '--no-merges', `${base}..${branch}`]).split('\n').filter(Boolean).slice(0, 40);
    const stat = git(['diff', '--stat=100', `${base}...${branch}`]).split('\n').slice(-40).join('\n');
    return { commits, stat, at: Date.now() };
  } catch { return null; }
}
function need(v, what) { if (!v) throw new Error(`missing ${what}`); return v; }
function file(p) { return p ? readFileSync(p, 'utf8') : ''; }
function print(v) { console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2)); }
