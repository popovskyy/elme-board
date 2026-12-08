# Board

Roman's private board for several projects (Elme first): a Next.js app plus a runner on his PC that starts Claude on a ticket, one slot per project (Cursor is switched off until its subscription is bought: `ENABLED_RUNNERS` in `lib/logic.mjs`).

## Where things are

| Path | What |
| --- | --- |
| `~/Documents/BartGroup/board` | This repo (`github.com:popovskyy/elme-board`, branch `main`). The live services run from here. |
| `~/Documents/BartGroup/board/data/` | Runner data of projects other than Elme: `projects/<id>/handoff`, `projects/<id>/board.md`, `runner-queue.json` (git-ignored, `BOARD_DATA_DIR` overrides). |
| `~/Documents/BartGroup/board/backups/` | Database dumps (git-ignored). |
| `~/Documents/BartGroup/board/deploy/systemd/` | The two user services, see its README. |
| `~/Documents/BartGroup/board-dev` | Development worktree of this repo, branch `multi-project`, db `board_dev`, port 4410. |
| `~/.board-worktrees/<project>/` | The runner's own git worktrees for projects in `worktree` mode. Your working folders are never touched. |
| `elme-hyva/.roadmap/` | Elme's project data only: `handoff/`, `board.md`, `design/`, `reports/`, `archive/`. `elme-hyva/.roadmap/app` is a link to this repo, so old paths in Elme's agent files keep working. |

## Run locally

On this PC the board already runs: service `board-web` on port 4400 with the real data (see "Local board" below). Do not repeat the first-time setup here:

- `cp .env.example .env` would overwrite the runner's settings.
- Never start a second copy on port 4400: that is the runner's address, and it acts on whatever answers there.
- Never run `npm run seed` against the board database: with `--force` it empties the tables first.
- The old JSON boards are in `backups/old-json/`. Do not put them back: `data/board.json` has a waiting ticket that would start an agent.
- Never `pkill -f runner.mjs`: it also matches the live runner.

For development use `~/Documents/BartGroup/board-dev` (another port and database, so the runner never sees it):

```bash
npm install
npx next dev -p 4410 -H 127.0.0.1
npm test
```

## Local board (this PC, home network only)

Replaces Vercel + Neon. Postgres runs in Docker (`db/local/compose.yml`, container `elme-board-pg`, reachable from this PC only), the app runs as the user service `board-web` on port 4400, the runner as `board-runner`. Private settings, including the login password, are in `.env.web` (git-ignored).

- PC: http://127.0.0.1:4400/board. Phone on home Wi-Fi: `http://<PC address>:4400/board`.
- The port is open on every network the laptop joins; only the password protects it, over plain HTTP.
- Status: `systemctl --user status board-web board-runner`, logs: `journalctl --user -u board-web -f` / `-u board-runner -f`.
- Database: `docker compose --env-file .env.web -f db/local/compose.yml up -d`. The data lives in the volume `elme-board-pg-data`; `down -v` deletes it.
- After a code change: `npm run build && systemctl --user restart board-web`.

### Moved from Vercel + Neon (2026-11-30 and 2026-12-01)

This board is the only live one. The runner and CLI use `BOARD_URL=http://127.0.0.1:4400` (`.env`). On 30.11 the open tickets were recreated here from the 29.11 mirror (hosted database blocked by its quota); on 01.12 texts, QA lists, dependencies, decisions, ticket history and run history were merged in from a dump of the hosted database. Statuses, branches and the work done here in between were kept. Done tickets are archived stubs (their history is here, their full text is only in the dump).

Nothing here depends on Vercel or Neon. The old hosted board is stale since 29.11 and not connected to the PC; the calories app's light button called it, so that button no longer works (the light button on this board does). The files `.env.neon-live.off`, `.env.vercel.local` and `backups/old-json/` are old copies, never a source to load from.

Copies in `backups/`: `neon-dump-20261201-085928.sql` (the whole hosted database), `local-board-before-merge-*.sql`. The local database has no automatic backup; to make one:

```bash
docker exec elme-board-pg pg_dump -U board --no-owner board > backups/local-board-$(date +%Y%m%d).sql
```

## What Done does (Elme: release to production and staging)

Done settings live in each project (project dialog, or `/api/projects/<id>`): base branch, push, staging, per repo. Bart repos merge locally only. The rest of this section is Elme.

Ticket branches are always cut from `production`. Never branch from `staging` and never merge a ticket branch into it.

On Done the runner (`runner/release.mjs`):

1. takes the new commits of `origin/production`, then merges the ticket branch into `production` (`Merge <ID>: <title>`);
2. pushes `production` (switch `PUSH_ON_MERGE=1`);
3. brings `staging` up to `production`: a fast-forward, or a merge when staging has commits of its own (switch `STAGING_BRANCH=staging`). A push to `staging` deploys the staging server. Nothing is ever forced. A push is not proof that the deploy worked.

- Only the built `styles.css` conflicts: it is built again from the merged sources (`npm run build`). The merge is refused if the new file lost a class that both sides had. The same happens before a run, when the runner takes `production` into the ticket branch.
- Any other conflict, a failed build or a dirty working tree: nothing is merged.
- Local commits on `production` that are not on the server and not this ticket's: nothing is merged, so Done never publishes unfinished work.
- Push of `production` or the update of `staging` fails: the ticket stays Done with the reason, and Retry merge finishes what is left. If someone pushed to `production` in between, local and remote have diverged: that one is fixed by hand.

Switch off: in the Elme project settings, clear staging (no deploy) or push (merge stays on the PC), then restart the runner. `journalctl --user -u board-runner` shows the mode at start.

## Layout

| Path | What |
| --- | --- |
| `public/board/index.html` | Board UI |
| `public/board/db-shim.js` | `window.claude.use('db')` surface backed by this API |
| `lib/logic.mjs` | Status rules, the one source; `npm run sync-logic` copies it to `public/board/logic.js` |
| `lib/store/file.ts`, `lib/store/pg.ts` + `db/schema.sql` | JSON file store (local) and Postgres store (Vercel, Neon) |
| `app/api/*` | board, tickets, log, decisions, runner/next, runner/merge, runner/heartbeat, runs |
| `lib/digest.mjs` + `app/api/digest` | Daily update (the Update button): what moved on one Kyiv day, as copy-ready text in Ukrainian and English, built from the ticket logs |
| `cli/board.mjs` | Agent CLI: show, next, take, built, qa, seo, ideas, block, decide, log, assign |
| `runner/runner.mjs` | PC runner (user service `board-runner`): heartbeat, poll, preflight, branch, spawn, stream, Stop, checkpoint, handoff, merge on Done |
| `runner/release.mjs` | The git steps of Done: merge, css rebuild, push, staging (tested with real git in temporary repositories) |
| `runner/orphans.mjs` | At start, closes runs that a reboot or a crash left as running (tested) |
| `runner/prompt.mjs` | What goes from the ticket log into an agent prompt; usage-limit detection (tested) |

After a change in `runner/`: `npm test`, then `systemctl --user restart board-runner` while no ticket is running.
