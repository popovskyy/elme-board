#!/usr/bin/env node
// Runner on Roman's PC: polls the board, runs Claude or Cursor on tickets, one at a time per project (projects run side
// by side), and releases a ticket branch when Roman presses Done (mergeRequested): merge into the ticket's base branch,
// then, when the repo has it switched on, push it and bring the staging branch up to it (release.mjs).
// Where it works: runner/workspace.mjs (Elme in place, every other repo in worktrees of its own).
// Outbound HTTPS only. Agents still must not merge/push/Done themselves.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueCompare, agentKit, kitSettings, kitPrompt, ENABLED_RUNNERS, otherRunner } from '../lib/logic.mjs';
import { DEFAULT_PROJECT, repoOf, baseOf, isQaOnly } from '../lib/projects.mjs';
import { loadEnv } from '../lib/env.mjs';
import { isLimit, formatLog } from './prompt.mjs';
import { lightsTodo } from '../lib/lights.mjs';
import { releaseNote } from './release.mjs';
import { releaseAsync, mergeAsync } from './jobs.mjs';
import { closeOrphanRuns } from './orphans.mjs';
import { run as exec, gitIn, resolveBin } from './exec.mjs';
import { ensureWorkspace, checkedOutIn, branchInUse } from './workspace.mjs';

const APP = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
loadEnv(path.join(APP, '.env.local'));
loadEnv(path.join(APP, '.env'));
const BASE = (process.env.BOARD_URL || 'http://127.0.0.1:4400').replace(/\/$/, '');
// Handoff notes, the board mirror and the report queue of projects other than Elme: data/ in the app
// (git-ignored). Elme keeps its own in elme-hyva/.roadmap (legacyHandoff).
const DATA_DIR = process.env.BOARD_DATA_DIR || path.join(APP, 'data');
const QUEUE_FILE = path.join(DATA_DIR, 'runner-queue.json');
const CLI_PATH = path.join(APP, 'cli', 'board.mjs');
const GENERIC_AGENTS = path.join(APP, 'agents');
const ROLES = { fe: 'fe-engineer', be: 'be-engineer', qa: 'qa-engineer', idea: 'idea-designer', seo: 'seo-engineer' };
const POLL_MS = 15_000;
const PROJECTS_POLL_MS = 60_000;
// Light switch: the board stores the wish, this runner applies it through the local dev-dashboard (it owns the HyperHDR logic).
// Own poll (not the ticket loop): it must work while an agent is busy for an hour. LIGHTS_POLL_SECONDS=0 turns it off.
const LIGHTS_API = (process.env.LIGHTS_API || 'http://127.0.0.1:7777').replace(/\/$/, '');
const LIGHTS_POLL_MS = Number(process.env.LIGHTS_POLL_SECONDS ?? 10) * 1000;
const LIGHTS_WISH_TTL_MS = 10 * 60_000; // a wish older than this is dropped, not applied hours later when the dashboard comes back
const BUSY_POLL_MS = 5_000;
const HEARTBEAT_MS = 30_000;
const MAX_RUN_MS = Number(process.env.MAX_RUN_MINUTES || 90) * 60_000;
// Usage limit on one tool: the ticket continues on the other one (AUTO_SWITCH_ON_LIMIT=0 turns this off).
const AUTO_SWITCH = process.env.AUTO_SWITCH_ON_LIMIT !== '0';
const LIMIT_COOLDOWN_MS = Number(process.env.LIMIT_COOLDOWN_MINUTES || 60) * 60_000;
// The limit is per account, so one value for all projects. Kept on the board (heartbeat), so a restart remembers it.
const limitedUntil = { claude: 0, cursor: 0 };
const NAME = { claude: 'Claude', cursor: 'Cursor' };
const limited = (r) => Date.now() < (limitedUntil[r] || 0);
// systemd starts the runner with a short PATH: the agent binaries are looked up once, by absolute path.
const USER_BINS = [path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.npm-global/bin'), path.join(os.homedir(), '.nvm/versions/node', process.version, 'bin'), '/usr/local/bin'];
const BIN = {
  claude: resolveBin(process.env.CLAUDE_BIN || 'claude', USER_BINS) || process.env.CLAUDE_BIN || 'claude',
  cursor: resolveBin(process.env.CURSOR_BIN || 'cursor-agent', USER_BINS) || process.env.CURSOR_BIN || 'cursor-agent',
};
// Model for headless Claude runs unless CLAUDE_FLAGS names one. Sonnet by default: the Claude Code default model
// used up the plan's limit on routine tickets. CLAUDE_MODEL= (empty) leaves the choice to Claude Code.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? 'sonnet';
// Headless Claude cannot ask for approval. Without CLAUDE_FLAGS it gets this allowlist instead of skipping all checks.
const CLAUDE_DEFAULT_FLAGS = [
  '--permission-mode', 'acceptEdits',
  // No Task: every subagent is a fresh context, and they multiplied the token use of a run.
  '--allowedTools', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Skill', 'TodoWrite',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git show:*)', 'Bash(git branch:*)', 'Bash(git rev-parse:*)',
  'Bash(docker ps:*)', 'Bash(docker exec:*)', 'Bash(bin/clinotty:*)', 'Bash(npm:*)', 'Bash(npx:*)', 'Bash(node:*)', 'Bash(python3:*)', 'Bash(bash .claude/skills/*)',
  'Bash(curl:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(grep:*)', 'Bash(find:*)', 'Bash(sed -n:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)', 'Bash(mkdir:*)',
  '--disallowedTools', 'Task', 'Bash(git push:*)', 'Bash(git merge:*)', 'Bash(git checkout:*)', 'Bash(git reset:*)', 'Bash(rm -rf:*)',
];
const BUILDERS = ['fe', 'be'];
const HANDOFF_ROLES = ['fe', 'be', 'qa'];
const RUNNER_MARK = '<!-- runner notes -->';

/**
 * One worker per project: its own slot (`busy`), its own loop. `busy` is
 * { ticketId, runId, child, ctx, handoff, untrackedAtStart, timedOut } while an agent runs, { ticketId, merging } during Done.
 */
const workers = new Map();
let shuttingDown = false;
let queue = loadQueue(); // run reports the board did not take (it was unreachable when the run ended)

// systemd stop / PC shutdown: end every agent, mark its run stopped, leave the ticket waiting so it restarts after boot.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    shuttingDown = true;
    await Promise.all([...workers.values()].map(async (w) => {
      const b = w.busy;
      if (!b?.child) return;
      killTree(b.child);
      const sha = b.ctx && BUILDERS.includes(b.ctx.role) ? await checkpoint(b.ctx, 'runner stopped', b.untrackedAtStart) : null;
      if (b.handoff) try { await writeRunnerNotes(b.ctx, { ...b.handoff, why: 'runner stopped (PC shutdown or service restart)', sha }); } catch (e) { warn(e); }
      await api(`/api/runs/${b.runId}`, { method: 'PATCH', body: { status: 'stopped', endedAt: Date.now(), lastLines: [`Runner stopped (PC shutdown or service restart). The ticket stays queued and restarts when the runner is back.${sha ? ` Unfinished work saved as ${sha}.` : ''}`] } }).catch(warn);
    }));
    process.exit(0);
  });
}

// Read the last heartbeat before sending one: it holds the usage limit, and a fresh POST would forget it.
try {
  const { status, serverNow } = await api('/api/runner/heartbeat');
  const skew = Date.now() - (serverNow || Date.now());
  for (const r of Object.keys(limitedUntil)) {
    const until = Number(status?.limitedUntil?.[r]) || 0;
    if (until + skew > Date.now()) { limitedUntil[r] = until + skew; console.log(`runner: ${NAME[r]} is resting after its usage limit until ${new Date(limitedUntil[r]).toISOString()}`); }
  }
} catch (e) { warn(`could not read the last heartbeat: ${e.message || e}`); }
heartbeat();
setInterval(heartbeat, HEARTBEAT_MS);
console.log(`runner: board ${BASE}, agents ${BIN.claude} / ${BIN.cursor}, data ${DATA_DIR}`);
projectsLoop();
if (LIGHTS_POLL_MS > 0) { console.log(`runner: light switch via ${LIGHTS_API} every ${LIGHTS_POLL_MS / 1000}s`); lightsLoop(); }

function heartbeat() {
  const slots = {};
  const stashes = {};
  for (const w of workers.values()) {
    slots[w.id] = w.busy?.ticketId ?? null;
    if (w.stashes) stashes[w.id] = w.stashes;
  }
  return api('/api/runner/heartbeat', {
    method: 'POST',
    body: { host: os.hostname(), busyWith: slots[DEFAULT_PROJECT] ?? null, slots, limitedUntil, pendingReports: queue.length, stashes },
  }).catch(warn);
}

// ---------- projects ----------

/** Starts a worker for every active project that has a repo; stops idle workers of projects that went away. */
async function projectsLoop() {
  try {
    const { projects } = await api('/api/projects');
    const live = new Set();
    let added = false;
    for (const p of projects || []) {
      if (p.archived || !(p.repos || []).length) continue;
      live.add(p.id);
      const w = workers.get(p.id);
      if (w) { w.project = p; continue; }
      const nw = makeWorker(p);
      workers.set(p.id, nw);
      console.log(`runner: project ${p.id}: ${p.repos.map((r) => `${r.key} ${r.mode === 'inplace' ? 'in place' : 'worktree'} → ${r.baseBranch} (${releaseMode(r)})`).join('; ')}`);
      loop(nw);
      added = true;
    }
    for (const w of workers.values()) {
      if (!live.has(w.id) && !w.busy) { w.stopped = true; clearTimeout(w.timer); workers.delete(w.id); console.log(`runner: project ${w.id} left (archived or no repo)`); }
    }
    if (added) heartbeat(); // the page shows the new project's slot now, not in 30 s
  } catch (e) { warn(`projects: ${e.message || e}`); }
  setTimeout(projectsLoop, workers.size ? PROJECTS_POLL_MS : POLL_MS);
}

function makeWorker(project) {
  const id = project.id;
  return {
    id, project, busy: null, orphansClosed: false, stopped: false, timer: null, stashes: 0,
    api: (p, init) => api(scope(p, id), init),
    cli: (args) => cli(args, id),
  };
}
const scope = (p, id) => `${p}${p.includes('?') ? '&' : '?'}project=${encodeURIComponent(id)}`;

async function loop(w) {
  if (w.stopped) return;
  try {
    if (!w.orphansClosed) {
      const closed = await closeOrphanRuns(w.api, { warn });
      w.orphansClosed = true;
      if (closed.length) console.log(`runner: ${w.id}: closed old runs left as running: ${closed.join(', ')}`);
    }
    if (!w.busy && !shuttingDown) {
      // A run report the board missed goes first: its ticket is still "waiting" on the board and would start again.
      if (await drainQueue(w)) { /* reports still pending: the board is not answering */ }
      else if (await mergeNext(w)) { /* merged one (Roman pressed Done) */ }
      else await pickNext(w);
    } else if (w.busy && !w.busy.merging && w.busy.runId) {
      await checkStop(w);
    }
  } catch (e) { warn(`${w.id}: ${e.message || e}`); }
  if (!w.stopped) w.timer = setTimeout(() => loop(w), w.busy ? BUSY_POLL_MS : POLL_MS);
}

async function pickNext(w) {
  // One queue across both tools, in the order the board shows (Run next first, then oldest).
  const picks = [];
  for (const runner of ENABLED_RUNNERS) {
    const { ticket, project } = await w.api(`/api/runner/next?runner=${runner}`);
    if (project) w.project = project;
    if (ticket) picks.push([ticket, runner]);
  }
  picks.sort((a, b) => queueCompare(a[0], b[0]));
  if (!picks.length) return;
  let [ticket, runner] = picks[0];
  const other = otherRunner(runner);
  if (AUTO_SWITCH && other && limited(runner) && !limited(other)) {
    // This tool hit its limit a moment ago: do not burn a start on it.
    ticket = await patchTicket(w, ticket, { runner: other });
    await w.cli(['log', ticket.id, '--who', 'watcher', '--kind', 'log', '--text', `${NAME[runner]} hit its usage limit recently, so the PC runs this ticket with ${NAME[other]}.`]).catch(warn);
    runner = other;
  }
  // The only tool is resting after its usage limit: the queue waits instead of failing one ticket per poll.
  if (limited(runner) && !other) return;
  // A ticket saved for a tool that is switched off runs with this one; `take` wants the two to agree.
  if ((ticket.runner || 'claude') !== runner) ticket = await patchTicket(w, ticket, { runner });
  await start(w, ticket, runner);
}

// ---------- lights ----------

async function lightsLoop() {
  try { await lightsTick(); } catch (e) { warn(e); }
  setTimeout(lightsLoop, LIGHTS_POLL_MS);
}

// One round: read the board's wish, apply it (or just read the strip), tell the board only when something changed.
async function lightsTick() {
  const { lights, serverNow } = await api('/api/lights');
  const todo = lightsTodo(lights);
  if (todo !== null && serverNow - lights.wantAt > LIGHTS_WISH_TTL_MS) {
    await api('/api/lights', { method: 'PATCH', body: { appliedAt: lights.wantAt, error: 'the wish was too old, not applied' } });
    return;
  }
  let report;
  try {
    const res = await fetch(`${LIGHTS_API}/api/lights${todo === null ? '' : `/${todo ? 'on' : 'off'}`}`, { method: todo === null ? 'GET' : 'POST', signal: AbortSignal.timeout(20_000) });
    const d = await res.json().catch(() => ({}));
    const ok = todo === null ? typeof d.on === 'boolean' : d.ok === true;
    report = { actual: typeof d.on === 'boolean' ? d.on : null, error: ok ? null : (d.error || 'the strip did not switch') };
    if (todo !== null) report.appliedAt = lights.wantAt; // handled, even if it failed: the page shows the error, no retry storm
  } catch {
    // dev-dashboard is down: the wish stays open (until it expires) and the page learns why
    report = { actual: null, error: 'dev-dashboard is not answering' };
  }
  const changed = todo !== null || report.actual !== lights.actual || report.error !== (lights.error ?? null);
  if (changed) await api('/api/lights', { method: 'PATCH', body: report });
}

// ---------- Done ----------

async function mergeNext(w) {
  const { tickets, project } = await w.api('/api/runner/merge'); // only done + mergeRequested rows, not the whole board
  if (project) w.project = project;
  const p = w.project;
  const pending = (tickets || [])
    .filter((t) => t.branch && t.branch !== 'main' && t.branch !== baseOf(p, t))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  if (!pending.length) return false;
  const t = pending[0];
  w.busy = { ticketId: t.id, merging: true };
  try {
    const repo = repoOf(p, t);
    const base = baseOf(p, t);
    let result;
    let ctx;
    try {
      if (!repo) throw new Error(`${p.name} has no repository for this ticket. Add one in the project settings.`);
      ctx = await context(w, t, repo, base);
      console.log(`runner: ${w.id}: merging ${t.id} branch ${t.branch} → ${base} (${releaseMode(repo)})`);
      if ((await ctx.has(t.branch)) && !(await ctx.related(t.branch))) throw new Error(rebaseHint(t.branch, base));
      result = await releaseAsync({
        repo: ctx.ws.base, branch: t.branch, base, remote: repo.remote || 'origin',
        push: !!repo.pushOnMerge, staging: repo.stagingBranch || '', detached: ctx.ws.detached,
        ticket: { id: t.id, title: t.title }, rebuild: repo.rebuildOnConflict || null,
      });
    } catch (e) {
      const err = String(e.message || e).slice(0, 500);
      warn(`${w.id}: merge ${t.id} failed: ${err}`);
      if (ctx && !ctx.ws.detached) await gitIn(ctx.ws.base).git(['checkout', base]).catch(() => {});
      // mergedAt is kept: a retry of a half-published ticket can fail while the merge is already on the PC.
      await patchTicket(w, t, { mergeRequested: false, mergeError: err, mergedAt: t.mergedAt ?? null });
      await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'note', '--text',
        `Merge into ${base} failed, nothing new was merged: ${err}\n\nFix the cause, then press Retry merge on this ticket.`,
      ]);
      return true;
    }
    // Merged. If saving the ticket fails now, the next poll runs the release again, which is safe to repeat.
    if (!ctx.ws.detached) await afterChange(ctx); // in place, the work folder is the one that just moved
    archiveHandoff(ctx, t.id);
    await patchTicket(w, t, { mergeRequested: false, mergedAt: Date.now(), mergeError: result.error ? result.error.slice(0, 500) : null });
    await w.cli(['log', t.id, '--who', 'watcher', '--kind', result.error ? 'note' : 'log', '--text',
      releaseNote(result, { branch: t.branch, base, remote: repo.remote || 'origin', push: !!repo.pushOnMerge, staging: repo.stagingBranch || '' }),
    ]);
    console.log(`runner: ${w.id}: merged ${t.id}${result.error ? ` (not fully published: ${result.error.split('\n')[0]})` : ''}`);
  } finally {
    w.busy = null;
  }
  return true;
}

/** For the service log: what Done does with a repo's switches. */
function releaseMode(repo) {
  if (!repo.pushOnMerge) return 'local only, push off';
  return repo.stagingBranch ? `push, then ${repo.remote || 'origin'}/${repo.stagingBranch}` : 'push, staging off';
}

// ---------- a run ----------

/**
 * Everything one ticket's git work needs: the worker, the repo and its folders, the base branch, and git helpers
 * bound to the work folder.
 */
async function context(w, t, repo, base) {
  const ws = await ensureWorkspace(w.id, repo);
  const g = gitIn(ws.work);
  const has = (b) => g.ok(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]);
  return {
    w, t, repo, ws, base, g, has,
    remote: repo.remote || 'origin',
    related: (b) => g.ok(['merge-base', base, b]), // a branch cut before the history was squashed shares nothing with the base
    isAncestor: (a, b) => g.ok(['merge-base', '--is-ancestor', a, b]),
    head: () => g.git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
    handoffDir: repo.legacyHandoff ? path.join(ws.work, '.roadmap', 'handoff') : path.join(DATA_DIR, 'projects', w.id, 'handoff'),
  };
}

/** The work folder on the base: the branch itself in place, a detached HEAD in a worktree (the branch may be checked out elsewhere). */
async function toBase(ctx) {
  await ctx.g.git(ctx.ws.detached ? ['checkout', '-q', '--detach', `refs/heads/${ctx.base}`] : ['checkout', '-q', ctx.base]);
}
async function checkout(ctx, args, branch) {
  try { await ctx.g.git(['checkout', '-q', ...args]); } catch (e) { throw new Error(branchInUse(e, branch) || e.message); }
}

async function start(w, t, runner) {
  try {
    await startInner(w, t, runner);
  } catch (e) {
    const msg = String(e.message || e).slice(0, 600);
    warn(`${w.id}: start ${t.id} failed: ${msg}`);
    if (w.busy?.ticketId === t.id && w.busy.child) return; // agent is running; its exit handler reports
    if (w.busy?.ctx) await w.busy.ctx.g.git(['merge', '--abort']).catch(() => {});
    if (w.busy && !w.busy.child) w.busy = null;
    await w.cli(['block', t.id, '--who', 'watcher', '--code', 'error', '--question', `The PC runner could not start this ticket:\n\n\`${msg}\``]).catch(warn);
  }
}

async function startInner(w, t, runner) {
  const board = await w.api('/api/board');
  const project = board.project || w.project;
  w.project = project;
  const repo = repoOf(project, t);
  if (!repo) {
    await w.cli(['block', t.id, '--who', 'watcher', '--code', 'error', '--question', `${project.name} has no repository for this ticket. Add one in the project settings, then rerun.`]);
    return;
  }
  // The base is taken once, when the ticket first starts: a later change of the repo's base does not move tickets in flight.
  const base = baseOf(project, t);
  if (!t.baseBranch || !t.repo) t = await patchTicket(w, t, { baseBranch: base, repo: repo.key });
  const ctx = await context(w, t, repo, base);
  w.busy = { ticketId: t.id, ctx }; // the slot is taken from here on, so the loop does not start a second ticket
  const problem = await preflight(ctx, t, board);
  if (problem) {
    w.busy = null;
    await w.cli(['block', t.id, '--who', 'watcher', '--code', problem.code, '--question', problem.text]);
    return;
  }
  const { g, has, related, isAncestor } = ctx;
  const role = t.holder;
  ctx.role = role;
  let branch = t.branch;
  let conflicts = [];
  await freshBase(ctx); // throws (the ticket is blocked with the reason) when local and remote base have diverged
  const stop = async (code, text) => { w.busy = null; await w.cli(['block', t.id, '--who', 'watcher', '--code', code, '--question', text]); };
  if (BUILDERS.includes(role)) {
    branch ||= `${t.id.toLowerCase()}-${slug(t.title)}`;
    if (t.resetBranch && (await has(branch))) {
      // Roman chose "Start over from the base branch": keep the old work under another name, cut a fresh branch.
      const keep = `${branch}-old-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
      await toBase(ctx);
      await g.git(['branch', '-m', branch, keep]);
      await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text', `Started over from \`${base}\`. The previous work is kept in branch \`${keep}\`.`]).catch(warn);
    }
    const exists = await has(branch);
    await checkout(ctx, exists ? [branch] : ['-b', branch, base], branch);
    if (exists && !(await related(branch))) {
      await toBase(ctx);
      return stop('conflict', rebaseHint(branch, base));
    }
    // Keep the ticket branch on top of the base branch (dependencies merged after the branch was cut, e.g. FE-01 under FE-02).
    if (exists && !(await isAncestor(base, branch))) {
      const failed = await takeBase(ctx, branch);
      if (failed) {
        conflicts = failed.conflicts || [];
        if (!t.resolveConflict) {
          return stop('conflict',
            `\`${base}\` conflicts with \`${branch}\` in: ${conflicts.map((f) => `\`${f}\``).join(', ') || 'several files'}.\n\n` +
            'Choose on this ticket: **Start over from the base branch** (the old branch is kept under a new name) or **Agent resolves the conflict**.');
        }
        // Roman chose "Agent resolves the conflict": start the merge again and leave it open for the agent.
        await g.git(['merge', '--no-edit', '-m', `Merge ${base} into ${branch}`, base]).catch(() => { /* the conflict */ });
      }
    }
    if (t.resetBranch || t.resolveConflict) {
      await w.api(`/api/tickets/${t.id}`, { method: 'PATCH', body: { patch: { resetBranch: false, resolveConflict: false } } }).catch(warn);
    }
  } else if (branch) {
    // QA / review roles test the branch as it would land: on top of today's base branch. Without this the
    // site ran a weeks-old branch (old home page, old PLP banner, 500s against the base DB).
    await checkout(ctx, [branch], branch);
    if ((await has(base)) && !(await related(branch))) {
      await toBase(ctx);
      return stop('conflict', rebaseHint(branch, base));
    }
    if ((await has(base)) && !(await isAncestor(base, branch))) {
      const failed = await takeBase(ctx, branch);
      if (failed) {
        const files = failed.conflicts || [];
        await toBase(ctx);
        return stop('conflict',
          `\`${base}\` conflicts with \`${branch}\` in: ${files.map((f) => `\`${f}\``).join(', ') || 'several files'}. ` +
          'QA would test a stale branch, so it did not start. Send it back to the builder with **Agent resolves the conflict**.');
      }
    }
  } else {
    await toBase(ctx);
  }
  await afterChange(ctx);
  const branchArgs = BUILDERS.includes(role) && branch ? ['--branch', branch] : [];
  await w.cli(['take', t.id, '--runner', runner, ...branchArgs]);
  if (t.stashFirst || t.skipChecks) {
    await w.api(`/api/tickets/${t.id}`, { method: 'PATCH', body: { patch: { stashFirst: false, skipChecks: false } } }).catch(warn);
  }

  // Logs are not on /api/board (transfer quota); the agent still needs Roman's answers and bug notes.
  const logDoc = await w.api(`/api/log/${t.id}`).catch(() => ({ entries: [] }));
  let prompt = buildPrompt(ctx, t, role, runner, branch, { ...board, log: { [t.id]: logDoc } });
  if (BUILDERS.includes(role) && branch) prompt += await resumeNote(ctx, branch);
  if (conflicts.length) {
    prompt += `\n\n# Merge in progress (do this first)\nThe runner merged \`${base}\` into \`${branch}\` and these files conflict: ${conflicts.join(', ')}.\n` +
      `Resolve them: keep ${base}'s version for anything outside this ticket, ` +
      ' keep this ticket\'s work where it is the ticket\'s scope. ' +
      'Then `git add` the files and `git commit --no-edit` to finish the merge. This is the one merge you may complete; then do the ticket.';
  }
  const extra = (runner === 'claude' ? process.env.CLAUDE_FLAGS : process.env.CURSOR_FLAGS) || '';
  const extraArgs = extra.trim() ? extra.trim().split(/\s+/).filter(Boolean) : (runner === 'claude' ? [...CLAUDE_DEFAULT_FLAGS] : []);
  if (runner === 'claude' && CLAUDE_MODEL && !modelOf(extraArgs)) extraArgs.push('--model', CLAUDE_MODEL);
  // Plugins on or off for this run, from the ticket's agent kit (settings on the command line win over the project's).
  const kit = agentKit(t, project);
  if (runner === 'claude') extraArgs.push('--settings', kitSettings(kit));
  // The handoff notes of a worktree project live outside the work folder; Claude may only write there when told.
  const handoffOutside = !ctx.handoffDir.startsWith(ctx.ws.work + path.sep);
  if (HANDOFF_ROLES.includes(role)) mkdirSync(ctx.handoffDir, { recursive: true });
  if (runner === 'claude' && handoffOutside && HANDOFF_ROLES.includes(role)) extraArgs.push('--add-dir', ctx.handoffDir);
  // Claude: prompt on stdin (a role file starts with `---`, which the CLI would read as an option),
  //   stream-json so the board shows what the agent is doing while it works.
  // Cursor: `cursor-agent -p --force --trust -- <prompt>` (prompt positional after `--` for the same reason).
  const cmd = BIN[runner];
  const args = runner === 'claude'
    ? ['-p', '--output-format', 'stream-json', '--verbose', ...extraArgs]
    : ['-p', '--force', '--trust', '--workspace', ctx.ws.work, ...extraArgs, '--', prompt];
  const model = modelOf(extraArgs) || (runner === 'cursor' ? 'Auto' : 'Claude Code default');
  console.log(`runner: ${w.id}: spawning ${path.basename(cmd)} for ${t.id} (${runner}, ${model}) in ${ctx.ws.work}`);
  // Record the run before the agent starts: if the board is unreachable, no agent runs untracked.
  const run = await w.api('/api/runs', { method: 'POST', body: { ticketId: t.id, runner, role, branch: branch || null, model } });
  // The board CLI the agent calls must report to this project and look at this folder and base.
  const env = { ...process.env, BOARD_PROJECT: w.id, REPO_DIR: ctx.ws.work, BASE_BRANCH: base };
  let child;
  try {
    child = spawn(cmd, args, { cwd: ctx.ws.work, env, stdio: [runner === 'claude' ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    child = null;
    await finishRun(w, { ctx, t, run, runner, role, branch, lines: [`spawn ${cmd}: ${e.message}`], meta: {}, code: 127, signal: null, spawnError: e.message });
    return;
  }
  // Listeners go on before any await: a fast exit (bad flag, auth, missing binary) must not be missed, or the slot stays busy forever.
  const busy = { ticketId: t.id, runId: run.id, child, ctx, untrackedAtStart: new Set() };
  w.busy = busy;
  const lines = [];
  if (HANDOFF_ROLES.includes(role)) busy.handoff = { runner, role, branch, lines };
  const push = (l) => { if (l.trim()) lines.push(l.slice(0, 400)); lines.splice(0, Math.max(0, lines.length - 50)); };
  let partial = '';
  const meta = {}; // filled from Claude's stream: model actually used, tokens and cost of the run
  const onOut = (buf) => {
    if (runner !== 'claude') { String(buf).split('\n').forEach(push); return; }
    const chunk = partial + String(buf);
    const parts = chunk.split('\n');
    partial = parts.pop();
    for (const p of parts) for (const l of claudeEvent(p, meta)) push(l);
  };
  child.stdout.on('data', onOut);
  child.stderr.on('data', (buf) => String(buf).split('\n').forEach(push));
  let ended = false;
  let deadline = null;
  let flush = null;
  // Exactly once, whichever comes first: `exit`, or `error` from a spawn that never started (ENOENT, EACCES).
  // `close` is not waited for: a dev server the agent left running can hold the pipes open for hours.
  const end = (code, signal, spawnError) => {
    if (ended) return;
    ended = true;
    clearInterval(flush);
    clearTimeout(deadline);
    if (partial) for (const l of claudeEvent(partial, meta)) push(l);
    finishRun(w, { ctx, t, run, runner, role, branch, lines, meta, code, signal, timedOut: !!busy.timedOut, spawnError }).catch(warn);
  };
  child.on('error', (e) => {
    push(`spawn ${cmd}: ${e.message}`);
    warn(`${w.id}: spawn ${cmd}: ${e.message}`);
    if (!child.pid) end(127, null, e.message);
  });
  child.on('exit', (code, signal) => end(code, signal));
  if (runner === 'claude') { child.stdin.on('error', () => {}); child.stdin.end(prompt); }
  if (!child.pid) return; // spawn failed: `error` follows and ends the run
  // Untracked files that were already there (Roman's own) stay out of a checkpoint commit.
  busy.untrackedAtStart = await untracked(ctx);
  deadline = setTimeout(() => { busy.timedOut = true; killTree(child); }, MAX_RUN_MS);
  // Only ship the tail — full agent transcripts in every PATCH ate Neon transfer.
  flush = setInterval(() => api(`/api/runs/${run.id}`, { method: 'PATCH', body: { lastLines: lines.slice(-40), seenAt: Date.now() } }).catch(warn), 5000);
  if (ended) { clearInterval(flush); clearTimeout(deadline); return; }
  api(`/api/runs/${run.id}`, { method: 'PATCH', body: { pid: child.pid } }).catch(warn);
  w.cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text',
    `PC started \`${path.basename(cmd)}\` as the ${ROLES[role]} on branch \`${branch || base}\`${ctx.ws.detached ? ` in ${ctx.ws.work}` : ''}, model ${model}.`]).catch(warn);
}

/**
 * A run ended (or never started). Tells the board; when it does not answer, saves the builder's work as a checkpoint
 * and keeps the report in a local queue that the worker sends before it starts anything else in that project.
 */
async function finishRun(w, r) {
  const { ctx, t, role } = r;
  const stopped = r.signal === 'SIGTERM' || r.signal === 'SIGKILL';
  const report = {
    projectId: w.id, ticketId: t.id, runId: r.run.id, runner: r.runner, role, branch: r.branch || null, base: ctx.base,
    repoKey: ctx.repo.key, code: r.code, signal: r.signal, timedOut: !!r.timedOut, stopped, spawnError: r.spawnError || null,
    lines: r.lines.slice(-50), meta: r.meta, endedAt: Date.now(), untrackedAtStart: [...(w.busy?.untrackedAtStart || [])],
  };
  try {
    if (shuttingDown) return;
    try {
      await deliver(w, report, ctx);
    } catch (e) {
      warn(`${w.id}: board unreachable after ${t.id} ended (${e.message || e}); the report waits on the PC`);
      // The work is safe on the ticket branch before anything else touches the folder.
      if (BUILDERS.includes(role)) report.sha = await checkpoint(ctx, runCode(report), new Set(report.untrackedAtStart));
      queue.push(report);
      saveQueue();
    }
  } finally {
    if (!shuttingDown) w.busy = null;
  }
}

const runCode = (o) => (o.timedOut ? 'timeout' : o.stopped ? 'stopped' : isLimit(o.lines.slice(-15).join('\n')) ? 'limit' : 'no_report');

/**
 * Tells the board how a run ended. Throws only while the board is unreachable (before anything was said about the
 * ticket), so a queued report can be sent again as a whole.
 */
async function deliver(w, o, ctx) {
  const api1 = (p, init) => retry(() => w.api(p, init), 4, 5_000);
  const status = o.stopped ? 'stopped' : o.code === 0 ? 'done' : 'failed';
  await retry(() => api(`/api/runs/${o.runId}`, { method: 'PATCH', body: { lastLines: o.lines, endedAt: o.endedAt, exitCode: o.code, status, ...(o.meta?.model ? { model: o.meta.model } : {}), ...(o.meta?.usage ? { usage: o.meta.usage } : {}) } }), 4, 5_000);
  const latest = await api1('/api/board');
  const now = latest?.tickets?.[o.ticketId];
  if (now && now.waiting && now.holder === o.role) {
    const t = { id: o.ticketId };
    const why = o.spawnError ? `The PC could not start the agent: ${o.spawnError}. Is \`${o.runner === 'claude' ? 'claude' : 'cursor-agent'}\` installed (or ${o.runner === 'claude' ? 'CLAUDE_BIN' : 'CURSOR_BIN'} set in .env)?`
      : o.timedOut ? `Agent ran longer than ${MAX_RUN_MS / 60_000} min and was stopped.`
        : o.stopped ? 'Stopped from the board.' : `Agent ended without a report (exit ${o.code}).`;
    const tail = o.lines.slice(-15).join('\n');
    if (o.role === 'seo') {
      // No plan is not a reason to stop the build: note it and hand the ticket on.
      await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'note', '--text', `SEO agent gave no plan. ${why}`]).catch(warn);
      await w.cli(['seo', t.id, '--report', '/dev/null']).catch(warn);
    } else if (o.role === 'idea') await w.cli(['ideas-restore', t.id, '--text', `${why}\n\n${tail}`]).catch(warn);
    else {
      const limit = !o.spawnError && isLimit(tail);
      const code = o.spawnError ? 'error' : runCode(o);
      const lead = limit ? `${NAME[o.runner]} hit its usage limit.${otherRunner(o.runner) ? ' Switch the runner and rerun.' : ' Rerun it when the limit resets.'}` : why;
      // Builder work in the tree would block the next run as "dirty" and get stashed away.
      // Commit it on the ticket branch so the rerun (same or other tool) continues from it.
      const sha = o.sha ?? (BUILDERS.includes(o.role) ? await checkpoint(ctx, code, new Set(o.untrackedAtStart || [])) : null);
      const saved = sha ? `\n\nUnfinished work is committed on \`${o.branch}\` as ${sha}; the rerun continues from it.` : '';
      // The handoff file tells the next run (either tool) where this one stopped; the board gets a copy.
      let notes = '';
      try { notes = await writeRunnerNotes(ctx, { runner: o.runner, role: o.role, branch: o.branch, lines: o.lines, why: lead, sha }, o.ticketId); } catch (e) { warn(e); }
      await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'handoff', '--text',
        notes ? notes.slice(0, 6000) : 'The agent left no handoff notes; the next run gets the runner notes (last output, changed files).']).catch(warn);
      if (limit) {
        limitedUntil[o.runner] = Date.now() + LIMIT_COOLDOWN_MS;
        heartbeat(); // the board shows the tool as resting, and a restart remembers it
        await api(`/api/runs/${o.runId}`, { method: 'PATCH', body: { limit: true } }).catch(warn);
      }
      const other = otherRunner(o.runner);
      if (limit && AUTO_SWITCH && other && !limited(other)) {
        // Ticket stays queued with the same agent role; only the tool changes. The next loop starts it.
        await w.api(`/api/tickets/${t.id}`).then((fresh) => patchTicket(w, fresh, { runner: other })).catch(warn);
        await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text', `${NAME[o.runner]} hit its usage limit. The PC continues this ticket with ${NAME[other]}.${saved}`]).catch(warn);
      } else {
        await w.cli(['block', t.id, '--who', 'watcher', '--code', code, '--question', `${lead}${saved} Last lines:\n\n${tail}`]).catch(warn);
      }
    }
  }
  writeBoardMd(w, ctx, latest);
}

/** Sends this project's queued reports. True while some are still waiting (the board does not answer). */
async function drainQueue(w) {
  const mine = queue.filter((o) => o.projectId === w.id);
  if (!mine.length) return false;
  for (const o of mine) {
    try {
      const repo = (w.project.repos || []).find((r) => r.key === o.repoKey) || repoOf(w.project, { id: o.ticketId });
      const ctx = { ...(await context(w, { id: o.ticketId }, repo, o.base)), role: o.role };
      await deliver(w, o, ctx);
      queue = queue.filter((x) => x !== o);
      saveQueue();
      console.log(`runner: ${w.id}: sent the saved report of ${o.ticketId}`);
    } catch (e) { warn(`${w.id}: saved report of ${o.ticketId} not sent yet: ${e.message || e}`); return true; }
  }
  return false;
}
function loadQueue() { try { return JSON.parse(readFileSync(QUEUE_FILE, 'utf8')); } catch { return []; } }
function saveQueue() {
  try {
    mkdirSync(path.dirname(QUEUE_FILE), { recursive: true });
    writeFileSync(`${QUEUE_FILE}.tmp`, JSON.stringify(queue, null, 1));
    renameSync(`${QUEUE_FILE}.tmp`, QUEUE_FILE);
  } catch (e) { warn(`report queue: ${e.message || e}`); }
}

async function checkStop(w) {
  const r = await api(`/api/runs/${w.busy.runId}`); // one row every 5 s, not the board
  if (r?.stopRequested && w.busy?.child) killTree(w.busy.child);
}

// Returns { code, text } when the ticket cannot start, else null. The code picks the buttons on the board.
// One-shot flags set from the board: stashFirst (stash local changes), skipChecks (run despite deps/decisions).
async function preflight(ctx, t, board) {
  const { g, w, repo, ws } = ctx;
  if (await g.ok(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
    // A previous agent died in the middle of a merge: drop it, the conflict logic runs again below.
    await g.git(['merge', '--abort']).then(() => console.log(`runner: ${w.id}: aborted an unfinished merge`), () => {});
  }
  const dirty = (await g.git(['status', '--porcelain', '--untracked-files=no'])).split('\n').filter(Boolean);
  if (dirty.length) {
    if (!t.stashFirst) {
      const files = dirty.slice(0, 8).map((l) => l.slice(3)).join(', ');
      return { code: 'dirty', text: `The ${ws.detached ? `runner's folder ${ws.work}` : `${repo.key} working tree`} on the PC has uncommitted changes (${files}).` };
    }
    // Named per project and ticket, so Roman can tell the runner's stashes from his own and from other projects'.
    const name = `board:${w.id}:${t.id} ${new Date().toISOString()}`;
    await g.git(['stash', 'push', '-m', name]);
    const all = await runnerStashes(ctx);
    console.log(`runner: ${w.id}: stashed local changes for ${t.id}`);
    await w.cli(['log', t.id, '--who', 'watcher', '--kind', 'note', '--text',
      `Stashed the uncommitted changes in ${ws.work} as \`${name}\` (${dirty.length} file(s): ${dirty.slice(0, 8).map((l) => l.slice(3)).join(', ')}). ` +
      `Get them back with \`git stash list\` and \`git stash apply\`.${all.length > 5 ? ` There are ${all.length} runner stashes of this project now: look through them.` : ''}`]).catch(warn);
  }
  else await runnerStashes(ctx);
  if (!ws.detached && (await ctx.head()) === 'HEAD') return { code: 'error', text: `The ${repo.key} repo on the PC is in detached HEAD state.` };
  if (t.holder === 'idea' || t.holder === 'seo') return null;
  const container = repo.preflight?.dockerContainer;
  if (container) {
    if (!(await containerUp(container))) {
      if (!repo.preflight.composeUp) return { code: 'docker', text: `Docker container \`${container}\` is not running on the PC.` };
      // After a reboot the stack is down (restart: "no"). Start it instead of asking Roman.
      console.log(`runner: ${w.id}: Docker stack is down, starting it`);
      await exec('docker', ['compose', 'up', '-d'], { cwd: repo.path, timeout: 300_000 }).catch(() => { /* checked below */ });
      if (!(await containerUp(container))) return { code: 'docker', text: `Docker stack is down and \`docker compose up -d\` did not bring \`${container}\` up. Is Docker running on the PC?` };
    }
  }
  if (t.skipChecks) return null;
  const qaOnly = isQaOnly(w.project, t.kind);
  // Dependencies gate the build, not QA of a build that already exists (skipChecks is one-shot,
  // so FE-35 built with "run anyway" was blocked again on BE-09 when it reached QA).
  if (t.holder === 'qa' && !qaOnly) return null;
  const tickets = board?.tickets || {};
  const decisions = board?.decisions || {};
  const need = qaOnly ? (t.extends || []) : (t.deps || []);
  // Archived dependencies (duplicates, dropped work) count as met.
  const openDeps = need.filter((id) => tickets[id]?.status !== 'done' && !tickets[id]?.archived);
  if (openDeps.length) return { code: 'deps', text: `Dependencies are not done yet: ${openDeps.join(', ')}.` };
  const openDec = (t.decisions || []).filter((id) => decisions[id]?.status !== 'decided');
  if (openDec.length) return { code: 'decisions', text: `Open decisions: ${openDec.join(', ')}. Decide them, or run anyway.` };
  return null;
}
/** This project's runner stashes (the page warns above 5). */
async function runnerStashes(ctx) {
  const all = (await ctx.g.git(['stash', 'list']).catch(() => '')).split('\n').filter((l) => l.includes(`board:${ctx.w.id}:`));
  ctx.w.stashes = all.length;
  return all;
}
async function containerUp(name) {
  try { return (await exec('docker', ['ps', '--format', '{{.Names}}'], { timeout: 30_000 })).split('\n').includes(name); } catch { return false; }
}

function roleText(project, role) {
  for (const dir of [project.agentsDir, GENERIC_AGENTS].filter(Boolean)) {
    const p = path.join(dir, `${ROLES[role]}.md`);
    if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  return `You are the ${ROLES[role]} of ${project.name}.`;
}

// The QA agent's handover for the team's tracker (Plane), in the bart-qa changelog's shape. The board adds Dev Branch.
const CHANGELOG_RULES = `With a passed verdict, also write --changelog: the handover for the team's tracker. Plain English, plain ASCII, nothing else in the file:

Change log
- <what changed, as a user or content person notices it: 2 to 4 lines, one fact each>

Steps For QA
1) <Area>, <site path or admin menu path, e.g. Catalog > Products>: <action>. Expected: <result>.

4 to 6 steps, one line each, for a tester on staging who has not seen the code. Cover the negative case and one thing that must not have changed. Paths only, never a guessed URL. No file names, commands, screenshots or QA item numbers.`;

function buildPrompt(ctx, t, role, runner, branch, board) {
  const project = ctx.w.project;
  const node = `node ${CLI_PATH}`;
  const pf = ` --project ${ctx.w.id}`;
  // Not just the tail: a long log would push the SEO plan and Roman's notes out of the prompt.
  const recent = formatLog(board?.log?.[t.id]?.entries);
  const chosen = (t.decisions || []).map((id) => {
    const d = board?.decisions?.[id];
    return d ? `- ${id}: ${d.status === 'decided' ? d.chosen : 'OPEN'}` : `- ${id}`;
  }).join('\n') || '(none)';
  return [
    roleText(project, role),
    project.context ? `\n\n# Project: ${project.name}\n${project.context}` : '',
    `\n\n# Ticket ${t.id}: ${t.title}`,
    `Branch: ${branch || ctx.base}. Base branch: ${ctx.base}. Repo: ${ctx.repo.key} (working folder ${ctx.ws.work}). Runner: ${runner}. Role: ${role}.`,
    `\nScope:\n${t.scope}\n\nRef:\n${t.ref}`,
    `\nDecisions:\n${chosen}`,
    `\nQA items (numbered from 0):\n${(t.qa || []).map((q, i) => `${i}. ${q}`).join('\n')}`,
    `\nRecent log (oldest first; start entries left out, the latest SEO plan, QA report, builder summary and Roman's notes always kept):\n${recent}`,
    kitPrompt(agentKit(t, project)),
    HANDOFF_ROLES.includes(role) ? handoffPrompt(ctx, t.id, role) : '',
    `\n\n# Reporting\nReport through the board CLI, then stop:\n` +
      (role === 'qa'
        ? `${node} qa ${t.id} --verdict passed|failed --checks '<json>' --report <file> [--changelog <file>]${pf}\n${CHANGELOG_RULES}`
        : role === 'seo'
          ? `${node} seo ${t.id} --report <file>${pf}\nWrite the SEO plan (or review) to the file first. Do not edit code, commit, merge, or block.`
          : role === 'idea'
            ? `${node} ideas ${t.id} --verdict ship|push --report <file>${pf}\nDo not edit code, commit, merge, or block. ship = leave this screen. push = it still feels like a static catalogue and the report says what to change.`
            : `${node} built ${t.id} --commits "<shas>" --summary <file>${pf}`) +
      (role === 'idea' || role === 'seo' ? '' : `\nIf blocked: ${node} block ${t.id} --question "<one question for Roman>"${pf}`) +
      `\nDo not merge, push, or mark Done — Roman presses Done on the board; the PC runner merges then.`,
  ].join('\n');
}

async function patchTicket(w, t, patch) {
  return w.api(`/api/tickets/${t.id}`, {
    method: 'PATCH',
    body: { patch: { ...patch, updatedAt: Date.now() }, ifVersion: t.version ?? 1 },
  });
}

function writeBoardMd(w, ctx, board) {
  if (!board?.tickets) return;
  try {
    const file = ctx.repo.legacyHandoff ? path.join(ctx.ws.work, '.roadmap', 'board.md') : path.join(DATA_DIR, 'projects', w.id, 'board.md');
    const lines = [`# ${w.project.name} board (local mirror)`, '', `Updated: ${new Date().toISOString()}`, ''];
    for (const t of Object.values(board.tickets).sort((a, b) => (a.seq ?? 999) - (b.seq ?? 999))) {
      lines.push(`- ${t.id} [${t.status}/${t.holder || '-'}] ${t.title}`);
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, lines.join('\n') + '\n');
  } catch (e) { warn(`board.md: ${e.message || e}`); }
}

/** The board CLI, reporting to one project. Settles once, also when node itself cannot start. */
function cli(args, projectId) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI_PATH, ...args], { stdio: 'inherit', env: { ...process.env, BOARD_PROJECT: projectId } });
    let done = false;
    const once = (fn) => (x) => { if (!done) { done = true; fn(x); } };
    p.on('error', once(reject));
    p.on('exit', once((c) => (c === 0 ? resolve() : reject(new Error(`board ${args[0]} exited ${c}`)))));
  });
}
/** Tries `times` times, waiting `waitMs`, then twice as long each time. */
async function retry(fn, times, waitMs) {
  for (let i = 1, wait = waitMs; ; i++, wait *= 2) {
    try { return await fn(); } catch (e) { if (i >= times) throw e; await new Promise((r) => setTimeout(r, wait)); }
  }
}
async function api(p, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.BOARD_TOKEN) headers.authorization = `Bearer ${process.env.BOARD_TOKEN}`;
  if (process.env.VERCEL_PROTECTION_BYPASS) headers['x-vercel-protection-bypass'] = process.env.VERCEL_PROTECTION_BYPASS;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${data.error || ''}`);
  return data;
}
// One stream-json line from `claude -p` → short readable lines for the live run view.
/** `meta` collects the model and, from the final `result` event, tokens, turns and cost. */
function claudeEvent(line, meta = {}) {
  let e;
  try { e = JSON.parse(line); } catch { return line.trim() ? [line] : []; }
  const out = [];
  if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
    for (const c of e.message.content) {
      if (c.type === 'text' && c.text.trim()) out.push(c.text.trim().split('\n')[0]);
      if (c.type === 'tool_use') {
        const i = c.input || {};
        const what = i.command || i.file_path || i.pattern || i.path || i.description || i.skill || '';
        out.push(`→ ${c.name}${what ? `: ${String(what).split('\n')[0]}` : ''}`);
      }
    }
  } else if (e.type === 'result') {
    const u = e.usage || {};
    meta.usage = {
      input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
      turns: e.num_turns || 0, costUsd: typeof e.total_cost_usd === 'number' ? e.total_cost_usd : null,
    };
    out.push(e.is_error ? `✗ ${e.subtype || 'error'}: ${String(e.result || '').split('\n')[0]}` : `✓ finished (${Math.round((e.duration_ms || 0) / 1000)} s)`);
  } else if (e.type === 'system' && e.subtype === 'init') {
    if (e.model) meta.model = e.model;
    out.push(`claude started · model ${e.model || '?'}`);
  }
  return out;
}

// ---------- handoff notes ----------
// One file per ticket: the agent keeps it current while it works, the runner adds its own notes when a run ends
// without a report. Elme: .roadmap/handoff in the repo (git-ignored there). Other projects: .roadmap/projects/<id>/handoff.
// Builder (fe/be) and QA keep separate files, so a QA run does not overwrite the builder's notes.
const handoffName = (id, role = 'fe') => `${id}${role === 'qa' ? '.qa' : ''}.md`;
const handoffPath = (ctx, id, role) => path.join(ctx.handoffDir, handoffName(id, role));
/** As the agent should write it: relative in place (as before), absolute when it lives outside the work folder. */
const handoffShown = (ctx, id, role) => (ctx.repo.legacyHandoff ? `.roadmap/handoff/${handoffName(id, role)}` : handoffPath(ctx, id, role));
function readHandoff(ctx, id, role) { try { return readFileSync(handoffPath(ctx, id, role), 'utf8'); } catch { return ''; } }
function handoffPrompt(ctx, id, role) {
  const prev = readHandoff(ctx, id, role).trim();
  const builder = role === 'qa' ? readHandoff(ctx, id, 'fe').split(RUNNER_MARK)[0].trim() : '';
  return `\n\n# Handoff file (write it as you go)
Path: \`${handoffShown(ctx, id, role)}\` (not in git, on this PC only). This run can stop at any moment (usage limit, timeout, Stop), and the next run may be the other tool (Claude or Cursor) with none of your context. Keep the file current so it can continue without redoing your work:
- Write it as soon as you have read the ticket and made a plan.
- Update it after each finished step and before any long command (build, tests, setup:upgrade, Playwright).
- Rewrite the sections, do not keep a diary. Under 80 lines, English.

Sections: \`## Goal\` (one line) · \`## Plan\` (\`- [x]\` done / \`- [ ]\` to do, in order) · \`## Decisions\` (what you chose and why, Roman's answers) · \`## Files\` (touched or created, what changed) · \`## State\` (what works, what is broken or half done) · \`## Next\` (the exact next step) · \`## Gotchas\` (traps you hit: commands, caches, quirks).
Leave everything from \`${RUNNER_MARK}\` down as it is; the runner writes that part.` +
    (prev ? `\n\n# Handoff from the previous run (read this first, then continue from "Next")\n${prev}` : '') +
    (builder ? `\n\n# The builder's handoff notes (context only, do not edit that file)\n${builder}` : '');
}
/** Replaces the runner part of the handoff file with this run's facts. Returns the agent's part. */
async function writeRunnerNotes(ctx, { runner, role, branch, lines, why, sha }, id = ctx.t.id) {
  mkdirSync(ctx.handoffDir, { recursive: true });
  const agentPart = readHandoff(ctx, id, role).split(RUNNER_MARK)[0].trim();
  let stat = '';
  try { if (branch && branch !== ctx.base && (await ctx.has(ctx.base))) stat = (await ctx.g.git(['diff', '--stat=100', `${ctx.base}...${branch}`])).split('\n').slice(-20).join('\n'); } catch { /* no diff */ }
  const fence = (x) => '```\n' + x + '\n```';
  const notes = [
    `## Runner notes, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    `${NAME[runner]} ran as the ${ROLES[role]} and stopped: ${why}`,
    sha ? `Unfinished work is committed as ${sha} on \`${branch}\`.` : '',
    stat ? `Changed against ${ctx.base}:\n${fence(stat)}` : '',
    lines?.length ? `Last agent output:\n${fence(lines.slice(-25).join('\n'))}` : '',
  ].filter(Boolean).join('\n\n');
  writeFileSync(handoffPath(ctx, id, role), `${agentPart || `# ${id} handoff\n\nThe agent did not write notes in this run.`}\n\n${RUNNER_MARK}\n${notes}\n`);
  return agentPart;
}
/** Merged into the base branch: keep the notes, out of the way of a reopened ticket's next run. */
function archiveHandoff(ctx, id) {
  for (const role of ['fe', 'qa']) {
    try {
      if (!existsSync(handoffPath(ctx, id, role))) continue;
      const done = path.join(ctx.handoffDir, 'done');
      mkdirSync(done, { recursive: true });
      renameSync(handoffPath(ctx, id, role), path.join(done, `${id}${role === 'qa' ? '.qa' : ''}-${Date.now()}.md`));
    } catch (e) { warn(`handoff ${id}: ${e.message || e}`); }
  }
}

// ---------- git helpers ----------

// Builder run ended without a report: commit what it left on the ticket branch (tracked changes and
// files the run created; .gitignore applies). Only on that branch, never on the base branch. Returns the short sha or null.
async function checkpoint(ctx, why, untrackedAtStart = new Set()) {
  const { g } = ctx;
  const ticketId = ctx.t.id;
  try {
    const branch = await ctx.head();
    if (!branch || branch === 'HEAD' || branch === 'main' || branch === ctx.base) return null;
    if (await g.ok(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) return null; // half-done merge: preflight aborts it
    await g.git(['add', '-u']);
    const created = [...(await untracked(ctx))].filter((f) => !untrackedAtStart.has(f));
    if (created.length) await g.git(['add', '--', ...created]);
    if (!(await g.git(['diff', '--cached', '--name-only']))) return null;
    await g.git(['commit', '--no-verify', '-m', `WIP ${ticketId}: checkpoint, run ended (${why})`]);
    const sha = await g.git(['rev-parse', '--short', 'HEAD']);
    console.log(`runner: ${ctx.w.id}: ${ticketId} checkpoint ${sha} on ${branch}`);
    return sha;
  } catch (e) { warn(`checkpoint ${ticketId}: ${e.message || e}`); return null; }
}
// Tells the next builder (Claude or Cursor) that the branch already has work, so it continues instead of redoing it.
async function resumeNote(ctx, branch) {
  const { g, base } = ctx;
  try {
    if (!(await ctx.has(base)) || !(await ctx.has(branch))) return '';
    const commits = await g.git(['log', '--oneline', `${base}..${branch}`]);
    if (!commits) return '';
    const stat = (await g.git(['diff', '--stat', `${base}...${branch}`])).split('\n').slice(-25).join('\n');
    return `\n\n# Continue the existing work (do not start over)\nBranch \`${branch}\` already has commits from an earlier run of this ticket ` +
      '(another tool or a run that hit a limit, timed out or was stopped). `WIP ... checkpoint` commits are unfinished work saved by the runner.\n' +
      `Read them first (\`git log ${base}..HEAD\`, \`git diff ${base}...HEAD\`), check what the scope and QA items still need, and continue from there. ` +
      'Keep the work that is right, fix what is not. Your report lists all commits of this ticket.\n\n' +
      `Commits:\n${commits.split('\n').slice(0, 30).join('\n')}\n\nFiles:\n${stat}`;
  } catch { return ''; }
}
async function untracked(ctx) {
  try { return new Set((await ctx.g.git(['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean)); } catch { return new Set(); }
}
function rebaseHint(branch, base) {
  return `Branch \`${branch}\` has no common history with \`${base}\` (it was cut before the history was squashed; the old tip is the tag \`archive/pre-squash-main\`), ` +
    `so it cannot be merged or updated from \`${base}\`. Rebase it first: \`git rebase --onto ${base} archive/pre-squash-main ${branch}\`.`;
}
/**
 * Bring the local base branch up to date with the remote before a branch is cut, updated or merged.
 * Never merges or forces: a local base ahead of the remote (merges not pushed yet) is kept as it is,
 * a base that diverged from the remote throws so the ticket is blocked with the reason.
 * A base checked out in a folder that is not the runner's is left alone (moving it would change that folder's files).
 */
async function freshBase(ctx) {
  const { repo, base, remote, w } = ctx;
  const main = gitIn(repo.path);
  const remotes = (await main.git(['remote']).catch(() => '')).split('\n').map((s) => s.trim());
  if (!remotes.includes(remote)) return; // a local-only repo: the base is what it is
  try { await main.git(['fetch', remote], { timeout: 120_000 }); } catch { return; /* offline: work from the local base */ }
  const remoteRef = `refs/remotes/${remote}/${base}`;
  if (!(await main.ok(['rev-parse', '--verify', '--quiet', remoteRef]))) return;
  if (!(await main.ok(['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]))) { await main.git(['branch', '--track', base, `${remote}/${base}`]); return; }
  if (await main.ok(['merge-base', '--is-ancestor', remoteRef, `refs/heads/${base}`])) return; // up to date, or local is ahead
  if (!(await main.ok(['merge-base', '--is-ancestor', `refs/heads/${base}`, remoteRef]))) {
    throw new Error(`Local \`${base}\` and \`${remote}/${base}\` have diverged. Fix it by hand (git log ${base}..${remote}/${base}), then retry.`);
  }
  if (!ctx.ws.detached && (await ctx.head()) === base) { await ctx.g.git(['merge', '--ff-only', remoteRef]); return; }
  const holders = await checkedOutIn(repo.path, base);
  if (holders.length) { warn(`${w.id}: \`${base}\` is behind ${remote} but checked out in ${holders.join(', ')}; left as it is`); return; }
  const [from, to] = await Promise.all([main.git(['rev-parse', `refs/heads/${base}`]), main.git(['rev-parse', remoteRef])]);
  await main.git(['update-ref', '-m', 'board: fast-forward to the remote', `refs/heads/${base}`, to, from]);
}
/**
 * Takes the base branch into the checked-out ticket branch. A conflict in the repo's built file alone is solved here,
 * as on Done. Returns null, or the error (with `conflicts`) after leaving the branch as it was.
 */
async function takeBase(ctx, branch) {
  try {
    const { rebuilt } = await mergeAsync({ repo: ctx.ws.work, ref: ctx.base, message: `Merge ${ctx.base} into ${branch}`, rebuild: ctx.repo.rebuildOnConflict || null });
    if (rebuilt) {
      await ctx.w.cli(['log', ctx.t.id, '--who', 'watcher', '--kind', 'log', '--text',
        `Took \`${ctx.base}\` into \`${branch}\`. Only the built ${path.basename(ctx.repo.rebuildOnConflict.file)} conflicted, so it was built again from the merged sources.`]).catch(warn);
    }
    return null;
  } catch (e) {
    warn(`${ctx.t.id}: \`${ctx.base}\` did not merge into ${branch}: ${e.message || e}`);
    return e;
  }
}
// After a branch switch: the repo's own commands (Elme: generated interceptors and caches belong to the old code,
// e.g. CartExtension without a new attribute -> 500 on every logged-in page). Skipped while its container is down.
async function afterChange(ctx) {
  const cmds = ctx.repo.afterChange || [];
  if (!cmds.length) return;
  const container = ctx.repo.preflight?.dockerContainer;
  if (container && !(await containerUp(container))) return;
  for (const c of cmds) {
    await exec('bash', ['-c', c], { cwd: ctx.ws.work, timeout: 180_000 }).catch((e) => warn(`${ctx.w.id}: after change: ${e.message || e}`));
  }
}
// The agent spawns shells and node; kill the whole process group, not just the CLI.
function killTree(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 10_000).unref();
}
function modelOf(args) {
  const i = args.findIndex((a) => a === '--model' || a.startsWith('--model='));
  if (i < 0) return null;
  return args[i].includes('=') ? args[i].split('=')[1] : args[i + 1] || null;
}
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 4).join('-'); }
function warn(e) { console.warn(`runner: ${e.message || e}`); }
