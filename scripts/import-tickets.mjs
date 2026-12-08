#!/usr/bin/env node
// Add a batch of tickets to the board from a JSON file.
//
//   npm run import-tickets -- scripts/tickets/2026-11-prod-gaps.json            # dry run: prints what it would add
//   npm run import-tickets -- scripts/tickets/2026-11-prod-gaps.json --apply    # creates the tickets
//   npm run import-tickets -- tickets.json --project price-board --apply         # into another project (default elme)
//
// Env (from .env or the shell), same as cli/board.mjs: BOARD_URL, BOARD_TOKEN, VERCEL_PROTECTION_BYPASS, BOARD_PROJECT.
// Safe to run twice: a ticket whose title is already on the board is skipped.
// File: { note, epic?, wave?, waveName?, tickets: [{ key, title, kind, epic, wave?, waveName?, repo?, deps, scope, ref, qa }] }.
//   epic / wave / waveName on the file apply to every ticket that has none. `wave` is a plan stage number; a stage that is
//   not on the board yet is created, named by `waveName` (else "Stage <n>").
//   repo  - the project's repo key the ticket works in (projects with more than one repo).
//   epic  - matched to a board epic by name or by its leading number ("5 PDP" finds the board's epic 5); wave comes from that epic.
//   extends - for UX (QA only) tickets: board ids that must be done before the ticket counts as ready.
//   deps  - board ids ("FE-25"; unknown ids are dropped with a warning) or "@key" of another ticket in the file.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.mjs';
import { DEFAULT_PROJECT, PROJECT_ID_RE } from '../lib/projects.mjs';

loadEnv(fileURLToPath(new URL('../.env', import.meta.url)));
const BASE = (process.env.BOARD_URL || 'http://127.0.0.1:4400').replace(/\/$/, '');
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const pi = args.indexOf('--project');
const PROJECT = (pi >= 0 ? args[pi + 1] : process.env.BOARD_PROJECT) || DEFAULT_PROJECT;
const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--project');
if (!file || !PROJECT_ID_RE.test(PROJECT)) { console.error('Usage: import-tickets <file.json> [--project <id>] [--apply]'); process.exit(1); }

try {
  await main();
} catch (e) {
  console.error(`import-tickets: ${e.message}`);
  process.exit(1);
}

async function main() {
  const { note, tickets, epic: fileEpic, wave: fileWave, waveName: fileWaveName } = JSON.parse(readFileSync(file, 'utf8'));
  const board = await api('/api/board');
  const kinds = (board.project?.kinds || []).map((k) => k.id);
  const repos = (board.project?.repos || []).map((r) => r.key);
  for (const t of tickets) {
    if (kinds.length && !kinds.includes(t.kind)) throw new Error(`${t.key}: kind ${t.kind} is not one of ${board.project.name}'s (${kinds.join(', ')})`);
    if (t.repo && !repos.includes(t.repo)) throw new Error(`${t.key}: repo ${t.repo} is not one of ${board.project.name}'s (${repos.join(', ') || 'none'})`);
  }
  const existing = Object.values(board.tickets || {});
  const byTitle = new Map(existing.map((t) => [norm(t.title), t.id]));
  const ids = new Set(existing.map((t) => t.id));
  const created = new Map(); // key -> board id
  let added = 0;

  console.log(`${BASE} · ${board.project?.name || PROJECT}: ${existing.length} tickets on the board. ${apply ? 'Creating' : 'Dry run (add --apply to create)'}:\n`);
  for (const t of order(tickets)) {
    const have = byTitle.get(norm(t.title));
    if (have) { created.set(t.key, have); console.log(`  skip   ${have}  ${t.title} (already on the board)`); continue; }
    const place = placeFor(t.epic || fileEpic, existing, t.wave ?? fileWave, t.waveName || fileWaveName);
    const deps = [];
    for (const d of t.deps || []) {
      if (d.startsWith('@')) { const id = created.get(d.slice(1)); id ? deps.push(id) : apply && console.warn(`         ${t.key}: dependency ${d} was not created`); }
      else if (ids.has(d)) deps.push(d);
      else console.warn(`         ${t.key}: dependency ${d} is not on the board, dropped`);
    }
    const ext = (t.extends || []).filter((d) => ids.has(d) || (console.warn(`         ${t.key}: ${d} is not on the board, dropped from extends`), false));
    const label = `[${place.epic || "no epic"}${place.wave ? `, stage ${place.wave}${place.newStage ? ` "${place.waveName}" (new)` : ''}` : ''}${t.repo ? `, ${t.repo}` : ''}]`;
    const { newStage, ...where } = place;
    // Later tickets of the same new stage find it on the "board" from here on.
    if (newStage) existing.push({ id: `@${t.key}`, epic: where.epic, wave: where.wave, waveName: where.waveName });
    if (!apply) { created.set(t.key, `@${t.key}`); console.log(`  add    ${t.kind}  ${t.title}  ${label}`); added++; continue; }
    const made = await api('/api/tickets', { method: 'POST', body: JSON.stringify({ title: t.title, kind: t.kind, scope: t.scope, ref: t.ref, qa: t.qa, deps, ...(t.repo ? { repo: t.repo } : {}), ...where }) });
    if (ext.length) await api(`/api/tickets/${made.id}`, { method: 'PATCH', body: JSON.stringify({ patch: { extends: ext } }) });
    await api(`/api/log/${made.id}`, { method: 'POST', body: JSON.stringify({ entry: { at: Date.now(), who: 'roman', kind: 'log', text: note || 'Created by import-tickets.' } }) });
    created.set(t.key, made.id); ids.add(made.id); added++;
    console.log(`  added  ${made.id}  ${t.title}`);
  }
  console.log(`\n${apply ? 'Added' : 'Would add'} ${added} of ${tickets.length}.`);
}

/** Tickets that others depend on go first, so "@key" resolves to a real id. */
function order(list) {
  const out = [], seen = new Set(), byKey = new Map(list.map((t) => [t.key, t]));
  const visit = (t) => {
    if (seen.has(t.key)) return;
    seen.add(t.key);
    for (const d of t.deps || []) if (d.startsWith('@') && byKey.has(d.slice(1))) visit(byKey.get(d.slice(1)));
    out.push(t);
  };
  list.forEach(visit);
  return out;
}

/** The board epic this ticket belongs to, and the plan stage most tickets of that epic sit in (or the one asked for). */
function placeFor(epic, existing, askedWave, askedName) {
  const num = (s) => String(s || '').match(/^\s*(\d+)/)?.[1];
  const epics = [...new Set(existing.map((t) => t.epic).filter(Boolean))];
  const found = epics.find((e) => norm(e) === norm(epic)) || (num(epic) && epics.find((e) => num(e) === num(epic))) || epic;
  const count = new Map();
  for (const t of existing) if (t.epic === found && t.wave) count.set(t.wave, (count.get(t.wave) || 0) + 1);
  if (askedWave && !existing.some((t) => t.wave === askedWave)) {
    return { epic: found, wave: askedWave, waveName: askedName || `Stage ${askedWave}`, newStage: true };
  }
  const wave = askedWave || [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const waveName = existing.find((t) => t.wave === wave)?.waveName;
  return wave ? { epic: found, wave, waveName } : { epic: found };
}

function norm(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }

async function api(path, init = {}) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.BOARD_TOKEN) headers.authorization = `Bearer ${process.env.BOARD_TOKEN}`;
  if (process.env.VERCEL_PROTECTION_BYPASS) headers['x-vercel-protection-bypass'] = process.env.VERCEL_PROTECTION_BYPASS;
  const res = await fetch(`${BASE}${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(PROJECT)}`, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${path}: ${res.status} ${body.error || ''}`.trim());
  return body;
}
