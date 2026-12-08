#!/usr/bin/env node
// Seed the store from ../board.json (export of the old artifact) into one project (--project, default elme).
// File store: copies to BOARD_FILE. Postgres: applies db/schema.sql and upserts rows.
// --force empties the whole database first (every project, runs, runner status, lights). It refuses the live board
// (database `board`, or Neon) unless --i-know-this-is-live is given too.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadEnv } from '../lib/env.mjs';
import { DEFAULT_PROJECT, PROJECT_ID_RE, elmeProject } from '../lib/projects.mjs';

loadEnv(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env.local'));
loadEnv(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env'));

const force = process.argv.includes('--force');
const live = process.argv.includes('--i-know-this-is-live');
const pi = process.argv.indexOf('--project');
const project = pi >= 0 ? process.argv[pi + 1] : DEFAULT_PROJECT;
if (!PROJECT_ID_RE.test(project || '')) { console.error(`Bad project id "${project}"`); process.exit(1); }
const srcArg = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--project');
const src = path.resolve(srcArg || '../board.json');
if (!existsSync(src)) { console.error(`No export at ${src}`); process.exit(1); }

/** The live board: database `board` on the PC, or Neon. Seeding there can wipe Roman's real tickets. */
function isLive(url) {
  try { const u = new URL(url); return u.hostname.includes('neon.tech') || u.pathname.replace(/^\//, '') === 'board'; } catch { return true; }
}
if (process.env.DATABASE_URL && isLive(process.env.DATABASE_URL) && !live) {
  console.error('DATABASE_URL points at the live board. Seed a copy (board_dev), or add --i-know-this-is-live if you really mean it.');
  process.exit(1);
}

if (process.env.DATABASE_URL) {
  await seedPostgres(process.env.DATABASE_URL, src, force);
} else {
  seedFile(src, force);
}

function seedFile(source, overwrite) {
  const dest = path.resolve(process.env.BOARD_FILE || './data/board.json');
  if (existsSync(dest) && !overwrite) { console.error(`${dest} exists; pass --force to overwrite.`); process.exit(1); }
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(source, dest);
  console.log(`Seeded ${dest} from ${source}`);
}

async function seedPostgres(url, source, overwrite) {
  const board = JSON.parse(readFileSync(source, 'utf8'));
  const schema = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/schema.sql'), 'utf8');
  const pool = new pg.Pool({
    connectionString: url,
    ssl: url.includes('neon.tech') || url.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined,
  });
  const client = await pool.connect();
  try {
    await client.query(schema);
    const count = await client.query('select count(*)::int as n from tickets where project_id = $1', [project]);
    if (count.rows[0].n > 0 && !overwrite) {
      console.error(`Postgres already has ${count.rows[0].n} tickets in ${project}; pass --force to empty the database first.`);
      process.exit(1);
    }
    await client.query('begin');
    if (overwrite) {
      await client.query('truncate tickets, decisions, ticket_log, runs, runner_status, lights, projects');
    }
    // The project must exist for the board to show its tickets. Elme gets its settings from .env, as on a first start.
    const pbody = project === DEFAULT_PROJECT ? elmeProject(process.env) : { id: project, name: project, repos: [], kinds: [{ id: 'FE', builder: 'fe' }, { id: 'BE', builder: 'be' }], roles: ['fe', 'be', 'qa'] };
    await client.query(`insert into projects (id, body, version) values ($1, $2::jsonb, 1) on conflict (id) do nothing`, [project, JSON.stringify(pbody)]);
    for (const [id, t] of Object.entries(board.tickets || {})) {
      const body = { ...t, id, version: t.version ?? 1, runner: t.runner ?? 'claude' };
      await client.query(
        `insert into tickets (project_id, id, body, version, updated_at) values ($5, $1, $2::jsonb, $3, to_timestamp(($4::bigint)/1000.0))
         on conflict (project_id, id) do update set body = excluded.body, version = excluded.version, updated_at = excluded.updated_at`,
        [id, JSON.stringify(body), body.version, t.updatedAt || Date.now(), project],
      );
    }
    for (const [id, d] of Object.entries(board.decisions || {})) {
      const body = { ...d, id, version: d.version ?? 1 };
      await client.query(
        `insert into decisions (project_id, id, body, version) values ($4, $1, $2::jsonb, $3)
         on conflict (project_id, id) do update set body = excluded.body, version = excluded.version`,
        [id, JSON.stringify(body), body.version, project],
      );
    }
    for (const [id, doc] of Object.entries(board.log || {})) {
      await client.query(
        `insert into ticket_log (project_id, ticket_id, entries, version) values ($4, $1, $2::jsonb, $3)
         on conflict (project_id, ticket_id) do update set entries = excluded.entries, version = excluded.version`,
        [id, JSON.stringify(doc.entries || []), doc.version ?? 1, project],
      );
    }
    await client.query('commit');
    console.log(`Seeded Postgres project ${project} from ${source}: ${Object.keys(board.tickets || {}).length} tickets, ${Object.keys(board.decisions || {}).length} decisions`);
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}
