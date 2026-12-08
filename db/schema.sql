-- Postgres schema of the board. Bodies are JSONB with the shapes in lib/store/types.ts; `version` drives optimistic concurrency.
-- Keep in sync with SCHEMA in lib/store/pg.ts (the server applies that copy, and migrates a board from before projects).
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
