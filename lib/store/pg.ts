import pg from 'pg';
import { emptyLights } from '../lights.mjs';
import { elmeProject } from '../projects.mjs';
import {
  buildTicket, NewTicket, nextId, normalizeRunnerStatus,
  Board, ConflictError, Decision, LogDoc, LogEntry, NotFoundError, Project, ProjectStore, Run, RunnerStatus, Store, Ticket, RunStat, Lights,
} from './types';

const { Pool } = pg;

// Keep in sync with db/schema.sql (inlined so the server bundle has it). Fresh databases get this shape directly;
// MIGRATE below brings a database from before projects to it.
const SCHEMA = `
create table if not exists projects (
  id text primary key,
  body jsonb not null,
  version integer not null default 1,
  sort integer not null default 0
);
create table if not exists tickets (
  project_id text not null default 'elme',
  id text not null,
  body jsonb not null,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (project_id, id)
);
create table if not exists decisions (
  project_id text not null default 'elme',
  id text not null,
  body jsonb not null,
  version integer not null default 1,
  primary key (project_id, id)
);
create table if not exists ticket_log (
  project_id text not null default 'elme',
  ticket_id text not null,
  entries jsonb not null default '[]',
  version integer not null default 1,
  primary key (project_id, ticket_id)
);
create table if not exists runs (
  id uuid primary key,
  project_id text not null default 'elme',
  ticket_id text not null,
  body jsonb not null,
  version integer not null default 1,
  created_at timestamptz not null default now()
);
create table if not exists runner_status (
  id smallint primary key default 1 check (id = 1),
  last_seen_at timestamptz not null,
  host text not null,
  busy_with text,
  body jsonb not null default '{}'
);
create table if not exists lights (
  id smallint primary key default 1 check (id = 1),
  body jsonb not null
);
`;

// A board from before projects: every row is Elme's. Idempotent; runs in one transaction under a lock.
const MIGRATE = `
alter table tickets add column if not exists project_id text not null default 'elme';
alter table decisions add column if not exists project_id text not null default 'elme';
alter table ticket_log add column if not exists project_id text not null default 'elme';
alter table runs add column if not exists project_id text not null default 'elme';
alter table runner_status add column if not exists body jsonb not null default '{}';
do $$
declare t text; cols text; pk text; n int;
begin
  foreach t in array array['tickets:project_id, id', 'decisions:project_id, id', 'ticket_log:project_id, ticket_id'] loop
    cols := split_part(t, ':', 2);
    t := split_part(t, ':', 1);
    select conname, array_length(conkey, 1) into pk, n from pg_constraint where conrelid = t::regclass and contype = 'p';
    if n = 1 then
      execute format('alter table %I drop constraint %I', t, pk);
      execute format('alter table %I add primary key (%s)', t, cols);
    end if;
  end loop;
end $$;
drop index if exists runs_ticket;
create index if not exists runs_project_ticket on runs (project_id, ticket_id, created_at desc);
create index if not exists runs_project_created on runs (project_id, created_at desc);
`;

type Q = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params?: unknown[]) => Promise<pg.QueryResult<T>>;

function statusRow(s: { last_seen_at: Date; host: string; busy_with: string | null; body: Partial<RunnerStatus> | null } | undefined): RunnerStatus | null {
  if (!s) return null;
  const body = s.body || {};
  return normalizeRunnerStatus({ ...body, lastSeenAt: +new Date(s.last_seen_at), host: s.host, busyWith: s.busy_with, slots: body.slots });
}

// Postgres store. Same contract as FileStore: versions, ConflictError, NotFoundError.
export class PgStore implements Store {
  private pool: pg.Pool;
  private ready: Promise<void>;

  constructor(url: string) {
    this.pool = new Pool({ connectionString: url, max: 3, ssl: url.includes('sslmode=require') || url.includes('neon.tech') ? { rejectUnauthorized: false } : undefined });
    this.ready = this.ensureSchema();
    this.ready.catch(() => { /* every query awaits it and reports the error */ });
  }

  private async ensureSchema() {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      // Two server processes starting at once must not migrate twice.
      await client.query('select pg_advisory_xact_lock(441000)');
      await client.query(SCHEMA);
      await client.query(MIGRATE);
      // Elme exists from the first start: the runner and the CLI without ?project= mean it.
      const elme = elmeProject(process.env);
      await client.query('insert into projects (id, body, sort) values ($1, $2::jsonb, $3) on conflict (id) do nothing', [elme.id, JSON.stringify(elme), elme.sort]);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  readonly q: Q = async (text, params) => {
    await this.ready;
    return this.pool.query(text, params);
  };

  /** Runs `fn` in a transaction on one connection. */
  async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  project(id: string): ProjectStore {
    return new PgProjectStore(this, id);
  }

  async listProjects(): Promise<Project[]> {
    const r = await this.q<{ id: string; body: Project; version: number; sort: number }>('select id, body, version, sort from projects order by sort, id');
    return r.rows.map((x) => ({ ...x.body, id: x.id, version: x.version, sort: x.sort }));
  }

  async getProject(id: string): Promise<Project | null> {
    const r = await this.q<{ body: Project; version: number; sort: number }>('select body, version, sort from projects where id = $1', [id]);
    return r.rows[0] ? { ...r.rows[0].body, id, version: r.rows[0].version, sort: r.rows[0].sort } : null;
  }

  async createProject(p: Project): Promise<Project> {
    const body = { ...p, version: 1 };
    const r = await this.q('insert into projects (id, body, version, sort) values ($1, $2::jsonb, 1, $3) on conflict (id) do nothing', [p.id, JSON.stringify(body), p.sort ?? 100]);
    if (!r.rowCount) throw new ConflictError(0);
    return body;
  }

  async patchProject(id: string, patch: Partial<Project>, ifVersion?: number): Promise<Project> {
    return this.tx(async (c) => {
      const cur = await c.query<{ body: Project; version: number }>('select body, version from projects where id = $1 for update', [id]);
      if (!cur.rowCount) throw new NotFoundError(`No project ${id}`);
      const v = cur.rows[0].version;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      const next: Project = { ...cur.rows[0].body, ...patch, id, version: v + 1 };
      await c.query('update projects set body = $2::jsonb, version = $3, sort = $4 where id = $1', [id, JSON.stringify(next), v + 1, next.sort ?? 100]);
      return next;
    });
  }

  async heartbeat(status: RunnerStatus): Promise<void> {
    const s = normalizeRunnerStatus(status);
    await this.q(
      `insert into runner_status (id, last_seen_at, host, busy_with, body) values (1, to_timestamp($1::bigint / 1000.0), $2, $3, $4::jsonb)
       on conflict (id) do update set last_seen_at = excluded.last_seen_at, host = excluded.host, busy_with = excluded.busy_with, body = excluded.body`,
      [s.lastSeenAt, s.host, s.busyWith, JSON.stringify({ slots: s.slots, limitedUntil: s.limitedUntil, pendingReports: s.pendingReports || 0 })],
    );
  }

  async getRunnerStatus(): Promise<RunnerStatus | null> {
    const r = await this.q<{ last_seen_at: Date; host: string; busy_with: string | null; body: Partial<RunnerStatus> }>(
      'select last_seen_at, host, busy_with, body from runner_status where id = 1');
    return statusRow(r.rows[0]);
  }

  async getRun(id: string): Promise<(Run & { projectId: string }) | null> {
    const r = await this.q<{ body: Run; version: number; project_id: string }>('select body, version, project_id from runs where id = $1::uuid', [id]);
    return r.rows[0] ? { ...r.rows[0].body, id, version: r.rows[0].version, projectId: r.rows[0].project_id } : null;
  }

  async patchRun(id: string, patch: Partial<Run>): Promise<Run> {
    return this.tx(async (c) => {
      const cur = await c.query<{ body: Run; version: number }>('select body, version from runs where id = $1::uuid for update', [id]);
      if (!cur.rowCount) throw new NotFoundError(`No run ${id}`);
      const v = cur.rows[0].version;
      const next: Run = { ...cur.rows[0].body, ...patch, id, version: v + 1 };
      await c.query('update runs set body = $2::jsonb, version = $3 where id = $1::uuid', [id, JSON.stringify(next), v + 1]);
      return next;
    });
  }

  async getLights(): Promise<Lights> {
    const r = await this.q<{ body: Lights }>('select body from lights where id = 1');
    return { ...emptyLights(), ...r.rows[0]?.body };
  }

  // jsonb `||` merges only the given keys in one statement: the page's wish and the runner's report never overwrite each other.
  async patchLights(patch: Partial<Lights>): Promise<Lights> {
    const r = await this.q<{ body: Lights }>(
      `insert into lights (id, body) values (1, $1::jsonb)
       on conflict (id) do update set body = lights.body || excluded.body
       returning body`,
      [JSON.stringify(patch)],
    );
    return { ...emptyLights(), ...r.rows[0].body };
  }
}

class PgProjectStore implements ProjectStore {
  constructor(private s: PgStore, readonly projectId: string) {}

  private get q() { return this.s.q; }
  private get p() { return this.projectId; }

  async read(): Promise<Board> {
    const [light, logs] = await Promise.all([
      this.readLight(),
      this.q<{ ticket_id: string; entries: LogDoc['entries']; version: number }>('select ticket_id, entries, version from ticket_log where project_id = $1', [this.p]),
    ]);
    const log: Board['log'] = {};
    for (const r of logs.rows) log[r.ticket_id] = { entries: r.entries || [], version: r.version };
    return { ...light, log };
  }

  async readLight(): Promise<Omit<Board, 'log'> & { log?: undefined }> {
    // Skip ticket_log: full logs on every poll burned the Neon transfer quota.
    const [tickets, decisions, runtime, project] = await Promise.all([
      this.q<{ id: string; body: Ticket; version: number }>('select id, body, version from tickets where project_id = $1', [this.p]),
      this.q<{ id: string; body: Decision; version: number }>('select id, body, version from decisions where project_id = $1', [this.p]),
      this.readRuntime(),
      this.s.getProject(this.p),
    ]);
    const board: Omit<Board, 'log'> = { tickets: {}, decisions: {}, ...runtime, ...(project ? { project } : {}) };
    for (const r of tickets.rows) board.tickets[r.id] = { ...r.body, id: r.id, version: r.version };
    for (const r of decisions.rows) board.decisions[r.id] = { ...r.body, id: r.id, version: r.version };
    return board;
  }

  async readRuntime(): Promise<Pick<Board, 'runs' | 'runnerStatus' | 'lights'>> {
    const [runs, runnerStatus, lights] = await Promise.all([
      this.q<{ id: string; body: Run; version: number }>(
        `select id, body, version from runs
         where project_id = $1
           and (coalesce((body->>'endedAt')::bigint, 0) = 0 or coalesce((body->>'endedAt')::bigint, 0) > $2)
         order by created_at desc
         limit 15`,
        [this.p, Date.now() - 2 * 60 * 60 * 1000],
      ),
      this.s.getRunnerStatus(),
      this.s.getLights(),
    ]);
    const out: Record<string, Run> = {};
    for (const r of runs.rows) out[r.id] = { ...r.body, id: r.id, version: r.version, lastLines: (r.body.lastLines || []).slice(-20) };
    return { runs: out, runnerStatus, lights };
  }

  async patchTicket(id: string, patch: Partial<Ticket>, ifVersion?: number): Promise<Ticket> {
    return this.s.tx(async (c) => {
      const cur = await c.query<{ body: Ticket; version: number }>('select body, version from tickets where project_id = $1 and id = $2 for update', [this.p, id]);
      if (!cur.rowCount) throw new NotFoundError(`No ticket ${id}`);
      const v = cur.rows[0].version;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      const next: Ticket = { ...cur.rows[0].body, ...patch, id, version: v + 1 };
      await c.query('update tickets set body = $3::jsonb, version = $4, updated_at = now() where project_id = $1 and id = $2', [this.p, id, JSON.stringify(next), v + 1]);
      return next;
    });
  }

  async patchDecision(id: string, patch: Partial<Decision>, ifVersion?: number): Promise<Decision> {
    return this.s.tx(async (c) => {
      const cur = await c.query<{ body: Decision; version: number }>('select body, version from decisions where project_id = $1 and id = $2 for update', [this.p, id]);
      if (!cur.rowCount) throw new NotFoundError(`No decision ${id}`);
      const v = cur.rows[0].version;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      const next: Decision = { ...cur.rows[0].body, ...patch, id, version: v + 1 };
      await c.query('update decisions set body = $3::jsonb, version = $4 where project_id = $1 and id = $2', [this.p, id, JSON.stringify(next), v + 1]);
      return next;
    });
  }

  async getLog(id: string): Promise<LogDoc | null> {
    const r = await this.q<{ entries: LogDoc['entries']; version: number }>('select entries, version from ticket_log where project_id = $1 and ticket_id = $2', [this.p, id]);
    return r.rows[0] ? { entries: r.rows[0].entries || [], version: r.rows[0].version } : null;
  }

  async setLog(id: string, doc: LogDoc, ifVersion?: number): Promise<LogDoc> {
    return this.s.tx(async (c) => {
      const cur = await c.query<{ version: number }>('select version from ticket_log where project_id = $1 and ticket_id = $2 for update', [this.p, id]);
      const v = cur.rows[0]?.version ?? 0;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      const next = { entries: doc.entries, version: v + 1 };
      await c.query(
        `insert into ticket_log (project_id, ticket_id, entries, version) values ($1, $2, $3::jsonb, $4)
         on conflict (project_id, ticket_id) do update set entries = excluded.entries, version = excluded.version`,
        [this.p, id, JSON.stringify(doc.entries), next.version],
      );
      return next;
    });
  }

  async putRun(run: Run): Promise<Run> {
    const body = { ...run, version: 1 };
    await this.q(
      `insert into runs (id, project_id, ticket_id, body, version) values ($1::uuid, $2, $3, $4::jsonb, 1)
       on conflict (id) do update set body = excluded.body, version = excluded.version`,
      [run.id, this.p, run.ticketId, JSON.stringify(body)],
    );
    return body;
  }

  async getTicket(id: string): Promise<Ticket | null> {
    const r = await this.q<{ body: Ticket; version: number }>('select body, version from tickets where project_id = $1 and id = $2', [this.p, id]);
    return r.rows[0] ? { ...r.rows[0].body, id, version: r.rows[0].version } : null;
  }

  async waitingTickets(runner: string): Promise<Ticket[]> {
    const r = await this.q<{ id: string; body: Ticket; version: number }>(
      `select id, body, version from tickets
       where project_id = $1 and (body->>'waiting')::boolean is true and coalesce(body->>'runner', 'claude') = $2`, [this.p, runner]);
    return r.rows.map((x) => ({ ...x.body, id: x.id, version: x.version }));
  }

  async mergeTickets(): Promise<Ticket[]> {
    const r = await this.q<{ id: string; body: Ticket; version: number }>(
      `select id, body, version from tickets
       where project_id = $1 and body->>'status' = 'done' and (body->>'mergeRequested')::boolean is true`, [this.p]);
    return r.rows.map((x) => ({ ...x.body, id: x.id, version: x.version }));
  }

  async boardSig(): Promise<string> {
    const r = await this.q<{ sig: string }>(
      `select (select coalesce(sum(version), 0) || '.' || count(*) from tickets where project_id = $1) || '-' ||
              (select coalesce(sum(version), 0) || '.' || count(*) from decisions where project_id = $1) || '-' ||
              (select coalesce(max(version), 0) from projects where id = $1) as sig`, [this.p]);
    return r.rows[0].sig;
  }

  async runStats(since: number): Promise<RunStat[]> {
    // Only the fields the Insights tab shows: output lines stay in the database.
    const r = await this.q<{ id: string; ticket_id: string; runner: string; role: string; status: string; started_at: string | null; ended_at: string | null; model: string | null; usage: RunStat['usage'] | null }>(
      `select id, ticket_id, body->>'runner' as runner, body->>'role' as role, body->>'status' as status,
              body->>'startedAt' as started_at, body->>'endedAt' as ended_at, body->>'model' as model, body->'usage' as usage
         from runs
        where project_id = $1 and created_at > to_timestamp($2::double precision / 1000)
        order by created_at desc
        limit 3000`,
      [this.p, since],
    );
    return r.rows.map((x) => ({
      id: x.id, ticketId: x.ticket_id, runner: x.runner as RunStat['runner'], role: x.role as RunStat['role'], status: x.status as RunStat['status'],
      startedAt: Number(x.started_at) || 0, endedAt: Number(x.ended_at) || undefined, model: x.model || undefined, usage: x.usage || undefined,
    }));
  }

  async logsBetween(from: number, to: number): Promise<Record<string, LogEntry[]>> {
    // Only that day's entries, with long texts (QA reports, SEO plans) cut in the database.
    const r = await this.q<{ id: string; entries: LogEntry[] }>(
      `select l.ticket_id as id,
              jsonb_agg(jsonb_set(e, '{text}', to_jsonb(left(coalesce(e->>'text', ''), 700))) order by (e->>'at')::bigint) as entries
         from ticket_log l, jsonb_array_elements(l.entries) e
        where l.project_id = $1 and (e->>'at')::bigint >= $2 and (e->>'at')::bigint < $3
        group by l.ticket_id`, [this.p, from, to]);
    const out: Record<string, LogEntry[]> = {};
    for (const row of r.rows) out[row.id] = row.entries;
    return out;
  }

  async createTicket(input: NewTicket): Promise<Ticket> {
    return this.s.tx(async (c) => {
      // Two creates in one project never get the same id (other projects may create meanwhile).
      await c.query('select pg_advisory_xact_lock(441001, hashtext($1))', [this.p]);
      const r = await c.query<{ id: string; seq: number | null; ord: number | null; wave: number | null; wave_name: string | null }>(
        "select id, (body->>'seq')::float as seq, (body->>'order')::float as ord, (body->>'wave')::int as wave, body->>'waveName' as wave_name from tickets where project_id = $1", [this.p]);
      const id = nextId(input.kind, r.rows.map((x) => x.id));
      const seq = Math.max(0, ...r.rows.map((x) => x.seq || 0)) + 1;
      const order = Math.max(0, ...r.rows.map((x) => x.ord || 0)) + 1;
      // A stage number without its name (API callers, imports) takes the name the stage already has.
      const waveName = input.waveName || (input.wave ? r.rows.find((x) => x.wave === input.wave && x.wave_name)?.wave_name || undefined : undefined);
      const t = buildTicket(id, { ...input, waveName }, seq, order);
      await c.query('insert into tickets (project_id, id, body, version) values ($1, $2, $3::jsonb, 1)', [this.p, id, JSON.stringify(t)]);
      return { ...t, version: 1 };
    });
  }
}
