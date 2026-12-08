#!/usr/bin/env node
// Runner on Roman's PC: polls the board, runs Claude or Cursor one ticket at a time,
// and releases a ticket branch when Roman presses Done (mergeRequested): merge into the base branch (production),
// then, when switched on, push it and bring the staging branch up to it (release.mjs).
// Outbound HTTPS only. Agents still must not merge/push/Done themselves.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueCompare, agentKit, kitSettings, kitPrompt, ENABLED_RUNNERS, otherRunner } from '../lib/logic.mjs';
import { isLimit, formatLog } from './prompt.mjs';
import { lightsTodo } from '../lib/lights.mjs';
import { releaseTicket, releaseNote, mergeRebuilding, THEME_CSS } from './release.mjs';
import { closeOrphanRuns } from './orphans.mjs';

loadEnv(new URL('../.env.local', import.meta.url));
loadEnv(new URL('../.env', import.meta.url));
const BASE = (process.env.BOARD_URL || 'http://127.0.0.1:4400').replace(/\/$/, '');
const REPO = process.env.REPO_DIR || '/home/romanod/Documents/BartGroup/elme-hyva';
// Every ticket branch is cut from, QA-tested on top of, and merged into BASE_BRANCH, kept fresh from BASE_REMOTE.
// The company repo's `production` is the base; the old local `main` is an archive of the pre-squash history.
const BASE_BRANCH = process.env.BASE_BRANCH || 'production';
const BASE_REMOTE = process.env.BASE_REMOTE || 'origin';
// Two switches for Done (.env, then restart the runner). Without them the merge stays on the PC.
// PUSH_ON_MERGE=1 pushes the base branch to the company repo. STAGING_BRANCH=staging then also updates that branch
// from the base (only with the push on); a push to it deploys the staging server.
const PUSH_ON_MERGE = process.env.PUSH_ON_MERGE === '1';
const STAGING_BRANCH = process.env.STAGING_BRANCH || '';
const ROLES = { fe: 'fe-engineer', be: 'be-engineer', qa: 'qa-engineer', idea: 'idea-designer', seo: 'seo-engineer' };
const POLL_MS = 15_000;
// Light switch: the board stores the wish, this runner applies it through the local dev-dashboard (it owns the HyperHDR logic).
// Own poll (not the ticket loop): it must work while an agent is busy for an hour. 10 s costs ~8.6k small Vercel calls a day;
// LIGHTS_POLL_SECONDS=0 turns the feature off.
const LIGHTS_API = (process.env.LIGHTS_API || 'http://127.0.0.1:7777').replace(/\/$/, '');
const LIGHTS_POLL_MS = Number(process.env.LIGHTS_POLL_SECONDS ?? 10) * 1000;
const LIGHTS_WISH_TTL_MS = 10 * 60_000; // a wish older than this is dropped, not applied hours later when the dashboard comes back
const BUSY_POLL_MS = 5_000;
const HEARTBEAT_MS = 30_000;
const MAX_RUN_MS = Number(process.env.MAX_RUN_MINUTES || 90) * 60_000;
// Usage limit on one tool: the ticket continues on the other one (AUTO_SWITCH_ON_LIMIT=0 turns this off).
const AUTO_SWITCH = process.env.AUTO_SWITCH_ON_LIMIT !== '0';
const LIMIT_COOLDOWN_MS = Number(process.env.LIMIT_COOLDOWN_MINUTES || 60) * 60_000;
const limitedAt = { claude: 0, cursor: 0 };
const NAME = { claude: 'Claude', cursor: 'Cursor' };
// Model for headless Claude runs unless CLAUDE_FLAGS names one. Sonnet by default: the Claude Code default model
// used up the plan's limit on routine tickets. CLAUDE_MODEL= (empty) leaves the choice to Claude Code.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? 'sonnet';
const limited = (r) => Date.now() - limitedAt[r] < LIMIT_COOLDOWN_MS;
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

let busy = null; // { ticketId, runId, child } | { ticketId, merging: true }
let orphansClosed = false; // runs left "running" by an earlier runner, closed once before anything starts
let shuttingDown = false;
let untrackedAtStart = new Set();

// systemd stop / PC shutdown: end the agent, mark the run stopped, leave the ticket waiting so it restarts after boot.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    shuttingDown = true;
    if (busy?.child) {
      killTree(busy.child);
      const sha = busy.builderBranch ? checkpoint(busy.ticketId, busy.builderBranch, 'runner stopped') : null;
      if (busy.handoff) try { writeRunnerNotes(busy.ticketId, { ...busy.handoff, why: 'runner stopped (PC shutdown or service restart)', sha }); } catch (e) { warn(e); }
      await api(`/api/runs/${busy.runId}`, { method: 'PATCH', body: { status: 'stopped', endedAt: Date.now(), lastLines: [`Runner stopped (PC shutdown or service restart). The ticket stays queued and restarts when the runner is back.${sha ? ` Unfinished work saved as ${sha}.` : ''}`] } }).catch(warn);
    }
    process.exit(0);
  });
}

setInterval(() => api('/api/runner/heartbeat', { method: 'POST', body: { host: os.hostname(), busyWith: busy?.ticketId ?? null } }).catch(warn), HEARTBEAT_MS);
await api('/api/runner/heartbeat', { method: 'POST', body: { host: os.hostname(), busyWith: null } }).catch(warn);
console.log(`runner: polling ${BASE} every ${POLL_MS / 1000}s, repo ${REPO}`);
console.log(`runner: Done merges into ${BASE_BRANCH} (${releaseMode()})`);
loop();
if (LIGHTS_POLL_MS > 0) { console.log(`runner: light switch via ${LIGHTS_API} every ${LIGHTS_POLL_MS / 1000}s`); lightsLoop(); }

async function loop() {
  try {
    if (!orphansClosed) {
      const closed = await closeOrphanRuns(api, { warn });
      orphansClosed = true;
      if (closed.length) console.log(`runner: closed old runs left as running: ${closed.join(', ')}`);
    }
    if (!busy) {
      // Done → merge into the base branch first (Roman pressed Done on the phone).
      if (await mergeNext()) { /* merged one */ }
      else {
        // One queue across both tools, in the order the board shows (Run next first, then oldest).
        const picks = [];
        for (const runner of ENABLED_RUNNERS) {
          const { ticket } = await api(`/api/runner/next?runner=${runner}`);
          if (ticket) picks.push([ticket, runner]);
        }
        picks.sort((a, b) => queueCompare(a[0], b[0]));
        if (picks.length) {
          let [ticket, runner] = picks[0];
          const other = otherRunner(runner);
          if (AUTO_SWITCH && other && limited(runner) && !limited(other)) {
            // This tool hit its limit a moment ago: do not burn a start on it.
            ticket = await patchTicket(ticket, { runner: other });
            await cli(['log', ticket.id, '--who', 'watcher', '--kind', 'log', '--text', `${NAME[runner]} hit its usage limit recently, so the PC runs this ticket with ${NAME[other]}.`]).catch(warn);
            runner = other;
          }
          // The only tool is resting after its usage limit: the queue waits instead of failing one ticket per poll.
          if (!(limited(runner) && !other)) {
            // A ticket saved for a tool that is switched off runs with this one; `take` wants the two to agree.
            if ((ticket.runner || 'claude') !== runner) ticket = await patchTicket(ticket, { runner });
            await start(ticket, runner);
          }
        }
      }
    } else if (!busy.merging) {
      await checkStop();
    }
  } catch (e) { warn(e); }
  setTimeout(loop, busy ? BUSY_POLL_MS : POLL_MS);
}

async function lightsLoop() {
  try { await lightsTick(); } catch (e) { warn(e); }
  setTimeout(lightsLoop, LIGHTS_POLL_MS);
}

// One round: read the board's wish, apply it (or just read the strip), tell the board only when something changed.
async function lightsTick() {
  const { lights, serverNow } = await api('/api/lights');
  let todo = lightsTodo(lights);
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

async function mergeNext() {
  const { tickets } = await api('/api/runner/merge'); // only done + mergeRequested rows, not the whole board
  const pending = (tickets || [])
    .filter((t) => t.branch && t.branch !== 'main' && t.branch !== BASE_BRANCH)
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  if (!pending.length) return false;
  const t = pending[0];
  busy = { ticketId: t.id, merging: true };
  console.log(`runner: merging ${t.id} branch ${t.branch} → ${BASE_BRANCH} (${releaseMode()})`);
  try {
    let result;
    try {
      if (existsBranch(t.branch) && !relatedToBase(t.branch)) throw new Error(rebaseHint(t.branch));
      result = releaseTicket({
        repo: REPO, branch: t.branch, base: BASE_BRANCH, remote: BASE_REMOTE,
        push: PUSH_ON_MERGE, staging: STAGING_BRANCH,
        ticket: { id: t.id, title: t.title }, rebuild: THEME_CSS,
      });
    } catch (e) {
      const err = String(e.message || e).slice(0, 500);
      warn(`merge ${t.id} failed: ${err}`);
      try { git(['checkout', BASE_BRANCH]); } catch { /* ignore */ }
      // mergedAt is kept: a retry of a half-published ticket can fail while the merge is already on the PC.
      await patchTicket(t, { mergeRequested: false, mergeError: err, mergedAt: t.mergedAt ?? null });
      await cli(['log', t.id, '--who', 'watcher', '--kind', 'note', '--text',
        `Merge into ${BASE_BRANCH} failed, nothing new was merged: ${err}\n\nFix the cause, then press Retry merge on this ticket.`,
      ]);
      return true;
    }
    // Merged. If saving the ticket fails now, the next poll runs the release again, which is safe to repeat.
    try { refreshMagento(); } catch (e) { warn(`refresh magento: ${e.message || e}`); }
    archiveHandoff(t.id);
    await patchTicket(t, { mergeRequested: false, mergedAt: Date.now(), mergeError: result.error ? result.error.slice(0, 500) : null });
    await cli(['log', t.id, '--who', 'watcher', '--kind', result.error ? 'note' : 'log', '--text',
      releaseNote(result, { branch: t.branch, base: BASE_BRANCH, remote: BASE_REMOTE, push: PUSH_ON_MERGE, staging: STAGING_BRANCH }),
    ]);
    console.log(`runner: merged ${t.id}${result.error ? ` (not fully published: ${result.error.split('\n')[0]})` : ''}`);
  } finally {
    busy = null;
  }
  return true;
}

/** For the service log: what Done does with the current switches. */
function releaseMode() {
  if (!PUSH_ON_MERGE) return 'local only, push off';
  return STAGING_BRANCH ? `push, then ${BASE_REMOTE}/${STAGING_BRANCH}` : 'push, staging off';
}

async function start(t, runner) {
  try {
    await startInner(t, runner);
  } catch (e) {
    const msg = String(e.message || e).slice(0, 600);
    warn(`start ${t.id} failed: ${msg}`);
    if (busy?.ticketId === t.id && busy.child) return; // agent is running; its exit handler reports
    try { git(['merge', '--abort']); } catch { /* not merging */ }
    await cli(['block', t.id, '--who', 'watcher', '--code', 'error', '--question', `The PC runner could not start this ticket:\n\n\`${msg}\``]).catch(warn);
  }
}

async function startInner(t, runner) {
  const board = await api('/api/board');
  const problem = preflight(t, board);
  if (problem) {
    await cli(['block', t.id, '--who', 'watcher', '--code', problem.code, '--question', problem.text]);
    return;
  }

  const role = t.holder;
  let branch = t.branch;
  let conflicts = [];
  freshBase(); // throws (the ticket is blocked with the reason) when local and remote base have diverged
  if (role === 'fe' || role === 'be') {
    branch ||= `${t.id.toLowerCase()}-${slug(t.title)}`;
    if (t.resetBranch && existsBranch(branch)) {
      // Roman chose "Start over from the base branch": keep the old work under another name, cut a fresh branch.
      const keep = `${branch}-old-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
      git(['checkout', BASE_BRANCH]);
      git(['branch', '-m', branch, keep]);
      await cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text', `Started over from \`${BASE_BRANCH}\`. The previous work is kept in branch \`${keep}\`.`]).catch(warn);
    }
    const exists = existsBranch(branch);
    git(exists ? ['checkout', branch] : ['checkout', '-b', branch, BASE_BRANCH]);
    if (exists && !relatedToBase(branch)) {
      git(['checkout', BASE_BRANCH]);
      await cli(['block', t.id, '--who', 'watcher', '--code', 'conflict', '--question', rebaseHint(branch)]);
      return;
    }
    // Keep the ticket branch on top of the base branch (dependencies merged after the branch was cut, e.g. FE-01 under FE-02).
    if (exists && !isAncestor(BASE_BRANCH, branch)) {
      const failed = await takeBase(t, branch);
      if (failed) {
        conflicts = failed.conflicts || [];
        if (!t.resolveConflict) {
          await cli(['block', t.id, '--who', 'watcher', '--code', 'conflict', '--question',
            `\`${BASE_BRANCH}\` conflicts with \`${branch}\` in: ${conflicts.map((f) => `\`${f}\``).join(', ') || 'several files'}.\n\n` +
            'Choose on this ticket: **Start over from the base branch** (the old branch is kept under a new name) or **Agent resolves the conflict**.']);
          return;
        }
        // Roman chose "Agent resolves the conflict": start the merge again and leave it open for the agent.
        try { git(['merge', '--no-edit', '-m', `Merge ${BASE_BRANCH} into ${branch}`, BASE_BRANCH]); } catch { /* the conflict */ }
      }
    }
    if (t.resetBranch || t.resolveConflict) {
      await api(`/api/tickets/${t.id}`, { method: 'PATCH', body: { patch: { resetBranch: false, resolveConflict: false } } }).catch(warn);
    }
  } else if (branch) {
    // QA / review roles test the branch as it would land: on top of today's base branch. Without this the
    // site ran a weeks-old branch (old home page, old PLP banner, 500s against the base DB).
    git(['checkout', branch]);
    if (existsBranch(BASE_BRANCH) && !relatedToBase(branch)) {
      git(['checkout', BASE_BRANCH]);
      await cli(['block', t.id, '--who', 'watcher', '--code', 'conflict', '--question', rebaseHint(branch)]);
      return;
    }
    if (existsBranch(BASE_BRANCH) && !isAncestor(BASE_BRANCH, branch)) {
      const failed = await takeBase(t, branch);
      if (failed) {
        const files = failed.conflicts || [];
        git(['checkout', BASE_BRANCH]);
        await cli(['block', t.id, '--who', 'watcher', '--code', 'conflict', '--question',
          `\`${BASE_BRANCH}\` conflicts with \`${branch}\` in: ${files.map((f) => `\`${f}\``).join(', ') || 'several files'}. ` +
          'QA would test a stale branch, so it did not start. Send it back to the builder with **Agent resolves the conflict**.']);
        return;
      }
    }
  } else {
    git(['checkout', BASE_BRANCH]);
  }
  refreshMagento();
  const branchArgs = (role === 'fe' || role === 'be') && branch ? ['--branch', branch] : [];
  await cli(['take', t.id, '--runner', runner, ...branchArgs]);
  if (t.stashFirst || t.skipChecks) {
    await api(`/api/tickets/${t.id}`, { method: 'PATCH', body: { patch: { stashFirst: false, skipChecks: false } } }).catch(warn);
  }

  // Logs are not on /api/board (transfer quota); the agent still needs Roman's answers and bug notes.
  const logDoc = await api(`/api/log/${t.id}`).catch(() => ({ entries: [] }));
  let prompt = buildPrompt(t, role, runner, branch, { ...board, log: { [t.id]: logDoc } });
  if ((role === 'fe' || role === 'be') && branch) prompt += resumeNote(branch);
  if (conflicts.length) {
    prompt += `\n\n# Merge in progress (do this first)\nThe runner merged \`${BASE_BRANCH}\` into \`${branch}\` and these files conflict: ${conflicts.join(', ')}.\n` +
      `Resolve them: keep ${BASE_BRANCH}'s version for anything outside this ticket, ` +
      ' keep this ticket\'s work where it is the ticket\'s scope. ' +
      'Then `git add` the files and `git commit --no-edit` to finish the merge. This is the one merge you may complete; then do the ticket.';
  }
  const extra = (runner === 'claude' ? process.env.CLAUDE_FLAGS : process.env.CURSOR_FLAGS) || '';
  const extraArgs = extra.trim() ? extra.trim().split(/\s+/).filter(Boolean) : (runner === 'claude' ? [...CLAUDE_DEFAULT_FLAGS] : []);
  if (runner === 'claude' && CLAUDE_MODEL && !modelOf(extraArgs)) extraArgs.push('--model', CLAUDE_MODEL);
  // Plugins on or off for this run, from the ticket's agent kit (settings on the command line win over the project's).
  const kit = agentKit(t);
  if (runner === 'claude') extraArgs.push('--settings', kitSettings(kit));
  // Claude: prompt on stdin (a role file starts with `---`, which the CLI would read as an option),
  //   stream-json so the board shows what the agent is doing while it works.
  // Cursor: `cursor-agent -p --force --trust -- <prompt>` (prompt positional after `--` for the same reason).
  const [cmd, args] = runner === 'claude'
    ? ['claude', ['-p', '--output-format', 'stream-json', '--verbose', ...extraArgs]]
    : ['cursor-agent', ['-p', '--force', '--trust', '--workspace', REPO, ...extraArgs, '--', prompt]];
  const model = modelOf(extraArgs) || (runner === 'cursor' ? 'Auto' : 'Claude Code default');
  console.log(`runner: spawning ${cmd} for ${t.id} (${runner}, ${model})`);
  // Record the run before the agent starts: if the board is unreachable, no agent runs untracked.
  const run = await api('/api/runs', { method: 'POST', body: { ticketId: t.id, runner, role, branch: branch || null, model } });
  const child = spawn(cmd, args, { cwd: REPO, stdio: [runner === 'claude' ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
  // Listeners go on before any await: a fast exit (bad flag, auth) must not be missed, or the runner stays busy forever.
  busy = { ticketId: t.id, runId: run.id, child, builderBranch: (role === 'fe' || role === 'be') ? branch : null };
  const lines = [];
  if (HANDOFF_ROLES.includes(role)) busy.handoff = { runner, role, branch, lines };
  // Untracked files that were already there (Roman's own) stay out of a checkpoint commit.
  untrackedAtStart = untracked();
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
  child.on('error', (e) => { push(`spawn ${cmd}: ${e.message}`); warn(`spawn ${cmd}: ${e.message}`); });
  if (runner === 'claude') { child.stdin.on('error', () => {}); child.stdin.end(prompt); }
  const deadline = setTimeout(() => { busy && (busy.timedOut = true); killTree(child); }, MAX_RUN_MS);
  // Only ship the tail — full agent transcripts in every PATCH ate Neon transfer.
  const flush = setInterval(() => api(`/api/runs/${run.id}`, { method: 'PATCH', body: { lastLines: lines.slice(-40), seenAt: Date.now() } }).catch(warn), 5000);
  api(`/api/runs/${run.id}`, { method: 'PATCH', body: { pid: child.pid } }).catch(warn);
  cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text',
    `PC started \`${cmd}\` as the ${ROLES[role]} on branch \`${branch || BASE_BRANCH}\`, model ${model}.`]).catch(warn);

  child.on('exit', async (code, signal) => {
    clearInterval(flush);
    clearTimeout(deadline);
    if (partial) for (const l of claudeEvent(partial, meta)) push(l);
    if (shuttingDown) return;
    const timedOut = !!busy?.timedOut;
    const stopped = signal === 'SIGTERM' || signal === 'SIGKILL';
    await api(`/api/runs/${run.id}`, { method: 'PATCH', body: { lastLines: lines, endedAt: Date.now(), exitCode: code, status: stopped ? 'stopped' : code === 0 ? 'done' : 'failed', ...(meta.model ? { model: meta.model } : {}), ...(meta.usage ? { usage: meta.usage } : {}) } }).catch(warn);
    // The board can be unreachable for a moment (Wi-Fi, Vercel): without it the run would end with no
    // checkpoint and no block, and the ticket would start again from a dirty tree.
    const latest = await retry(() => api('/api/board'), 6, 10_000).catch((e) => { warn(`board unreachable after ${t.id} ended: ${e.message || e}`); return null; });
    const now = latest?.tickets?.[t.id];
    if (now && now.waiting && now.holder === role) {
      const why = timedOut ? `Agent ran longer than ${MAX_RUN_MS / 60_000} min and was stopped.`
        : stopped ? 'Stopped from the board.' : `Agent ended without a report (exit ${code}).`;
      const tail = lines.slice(-15).join('\n');
      if (role === 'seo') {
        // No plan is not a reason to stop the build: note it and hand the ticket on.
        await cli(['log', t.id, '--who', 'watcher', '--kind', 'note', '--text', `SEO agent gave no plan. ${why}`]).catch(warn);
        await cli(['seo', t.id, '--report', '/dev/null']).catch(warn);
      }
      else if (role === 'idea') await cli(['ideas-restore', t.id, '--text', `${why}\n\n${tail}`]).catch(warn);
      else {
        const limit = isLimit(tail);
        const code = timedOut ? 'timeout' : stopped ? 'stopped' : limit ? 'limit' : 'no_report';
        const lead = limit ? `${runner === 'cursor' ? 'Cursor' : 'Claude'} hit its usage limit.${otherRunner(runner) ? ' Switch the runner and rerun.' : ' Rerun it when the limit resets.'}` : why;
        // Builder work in the tree would block the next run as "dirty" and get stashed away.
        // Commit it on the ticket branch so the rerun (same or other tool) continues from it.
        const sha = (role === 'fe' || role === 'be') ? checkpoint(t.id, branch, code) : null;
        const saved = sha ? `\n\nUnfinished work is committed on \`${branch}\` as ${sha}; the rerun continues from it.` : '';
        // The handoff file tells the next run (either tool) where this one stopped; the board gets a copy.
        let notes = '';
        try { notes = writeRunnerNotes(t.id, { runner, role, branch, lines, why: lead, sha }); } catch (e) { warn(e); }
        await cli(['log', t.id, '--who', 'watcher', '--kind', 'handoff', '--text',
          notes ? notes.slice(0, 6000) : 'The agent left no handoff notes; the next run gets the runner notes (last output, changed files).']).catch(warn);
        if (limit) limitedAt[runner] = Date.now();
        // The board shows the tool as resting while the cooldown lasts.
        if (limit) await api(`/api/runs/${run.id}`, { method: 'PATCH', body: { limit: true } }).catch(warn);
        const other = otherRunner(runner);
        if (limit && AUTO_SWITCH && other && !limited(other) && now) {
          // Ticket stays queued with the same agent role; only the tool changes. The next loop starts it.
          await api(`/api/tickets/${t.id}`).then((fresh) => patchTicket(fresh, { runner: other })).catch(warn);
          await cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text', `${NAME[runner]} hit its usage limit. The PC continues this ticket with ${NAME[other]}.${saved}`]).catch(warn);
        } else {
          await cli(['block', t.id, '--who', 'watcher', '--code', code, '--question', `${lead}${saved} Last lines:\n\n${tail}`]).catch(warn);
        }
      }
    }
    writeBoardMd(latest).catch(warn);
    busy = null;
  });
}

async function checkStop() {
  const run = await api(`/api/runs/${busy.runId}`); // one row every 5 s, not the board
  if (run?.stopRequested) killTree(busy.child);
}

// Returns { code, text } when the ticket cannot start, else null. The code picks the buttons on the board.
// One-shot flags set from the board: stashFirst (stash local changes), skipChecks (run despite deps/decisions).
function preflight(t, board) {
  if (existsSync(path.join(REPO, '.git', 'MERGE_HEAD'))) {
    // A previous agent died in the middle of a merge: drop it, the conflict logic runs again below.
    try { git(['merge', '--abort']); console.log('runner: aborted an unfinished merge'); } catch { /* ignore */ }
  }
  if (git(['status', '--porcelain', '--untracked-files=no']).trim()) {
    if (!t.stashFirst) {
      const files = git(['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean).slice(0, 8).map((l) => l.slice(3)).join(', ');
      return { code: 'dirty', text: `The elme-hyva working tree on the PC has uncommitted changes (${files}).` };
    }
    git(['stash', 'push', '-m', `board ${t.id} ${new Date().toISOString()}`]);
    console.log(`runner: stashed local changes for ${t.id}`);
  }
  if (git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() === 'HEAD') return { code: 'error', text: 'The PC repo is in detached HEAD state.' };
  if (t.holder === 'idea' || t.holder === 'seo') return null;
  try {
    if (!stackUp()) {
      // After a reboot the stack is down (restart: "no"). Start it instead of asking Roman.
      console.log('runner: Docker stack is down, starting it');
      try { execFileSync('docker', ['compose', 'up', '-d'], { cwd: REPO, stdio: 'ignore', timeout: 300_000 }); } catch { /* checked below */ }
      if (!stackUp()) return { code: 'docker', text: 'Docker stack is down and `docker compose up -d` did not bring `elme_php` up. Is Docker running on the PC?' };
    }
  } catch { return { code: 'docker', text: 'Docker is not available on the PC (is the Docker service running?).' }; }
  if (t.skipChecks) return null;
  // Dependencies gate the build, not QA of a build that already exists (skipChecks is one-shot,
  // so FE-35 built with "run anyway" was blocked again on BE-09 when it reached QA).
  if (t.holder === 'qa' && t.kind !== 'UX') return null;
  const tickets = board?.tickets || {};
  const decisions = board?.decisions || {};
  const need = t.kind === 'UX' ? (t.extends || []) : (t.deps || []);
  // Archived dependencies (duplicates, dropped work) count as met.
  const openDeps = need.filter((id) => tickets[id]?.status !== 'done' && !tickets[id]?.archived);
  if (openDeps.length) return { code: 'deps', text: `Dependencies are not done yet: ${openDeps.join(', ')}.` };
  const openDec = (t.decisions || []).filter((id) => decisions[id]?.status !== 'decided');
  if (openDec.length) return { code: 'decisions', text: `Open decisions: ${openDec.join(', ')}. Decide them, or run anyway.` };
  return null;
}

function buildPrompt(t, role, runner, branch, board) {
  const rolePath = `${REPO}/.claude/agents/${ROLES[role]}.md`;
  const roleFile = existsSync(rolePath) ? readFileSync(rolePath, 'utf8') : `You are the ${role} engineer for Elme.`;
  // Not just the tail: a long log would push the SEO plan and Roman's notes out of the prompt.
  const recent = formatLog(board?.log?.[t.id]?.entries);
  const chosen = (t.decisions || []).map((id) => {
    const d = board?.decisions?.[id];
    return d ? `- ${id}: ${d.status === 'decided' ? d.chosen : 'OPEN'}` : `- ${id}`;
  }).join('\n') || '(none)';
  return [
    roleFile,
    `\n\n# Ticket ${t.id}: ${t.title}`,
    `Branch: ${branch || BASE_BRANCH}. Runner: ${runner}. Role: ${role}.`,
    `\nScope:\n${t.scope}\n\nRef:\n${t.ref}`,
    `\nDecisions:\n${chosen}`,
    `\nQA items (numbered from 0):\n${(t.qa || []).map((q, i) => `${i}. ${q}`).join('\n')}`,
    `\nRecent log (oldest first; start entries left out, the latest SEO plan, QA report, builder summary and Roman's notes always kept):\n${recent}`,
    kitPrompt(agentKit(t)),
    HANDOFF_ROLES.includes(role) ? handoffPrompt(t.id, role) : '',
    `\n\n# Reporting\nReport through the board CLI, then stop:\n` +
      (role === 'qa'
        ? `node .roadmap/app/cli/board.mjs qa ${t.id} --verdict passed|failed --checks '<json>' --report <file>`
        : role === 'seo'
          ? `node .roadmap/app/cli/board.mjs seo ${t.id} --report <file>\nWrite the SEO plan (or review) to the file first. Do not edit code, commit, merge, or block.`
        : role === 'idea'
          ? `node .roadmap/app/cli/board.mjs ideas ${t.id} --verdict ship|push --report <file>\nDo not edit code, commit, merge, or block. ship = leave this screen. push = it still feels like a static catalogue and the report says what to change.`
          : `node .roadmap/app/cli/board.mjs built ${t.id} --commits "<shas>" --summary <file>`) +
      (role === 'idea' || role === 'seo' ? '' : `\nIf blocked: node .roadmap/app/cli/board.mjs block ${t.id} --question "<one question for Roman>"`) +
      `\nDo not merge, push, or mark Done — Roman presses Done on the board; the PC runner merges then.`,
  ].join('\n');
}

async function patchTicket(t, patch) {
  return api(`/api/tickets/${t.id}`, {
    method: 'PATCH',
    body: { patch: { ...patch, updatedAt: Date.now() }, ifVersion: t.version ?? 1 },
  });
}

async function writeBoardMd(board) {
  if (!board?.tickets) return;
  const lines = ['# Elme board (local mirror)', '', `Updated: ${new Date().toISOString()}`, ''];
  for (const t of Object.values(board.tickets).sort((a, b) => (a.seq ?? 999) - (b.seq ?? 999))) {
    lines.push(`- ${t.id} [${t.status}/${t.holder || '-'}] ${t.title}`);
  }
  writeFileSync(path.join(REPO, '.roadmap/board.md'), lines.join('\n') + '\n');
}

function cli(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [new URL('../cli/board.mjs', import.meta.url).pathname, ...args], { stdio: 'inherit' });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`board ${args[0]} exited ${c}`))));
  });
}
async function retry(fn, times, waitMs) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= times) throw e; await new Promise((r) => setTimeout(r, waitMs)); }
  }
}
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.BOARD_TOKEN) headers.authorization = `Bearer ${process.env.BOARD_TOKEN}`;
  if (process.env.VERCEL_PROTECTION_BYPASS) headers['x-vercel-protection-bypass'] = process.env.VERCEL_PROTECTION_BYPASS;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data.error || ''}`);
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

// Handoff file per ticket: the agent keeps it current while it works, the runner adds its own notes when a run
// ends without a report. Lives in .roadmap (git-ignored), so it never reaches the elme-hyva history.
const HANDOFF_ROLES = ['fe', 'be', 'qa'];
const RUNNER_MARK = '<!-- runner notes -->';
// Builder (fe/be) and QA keep separate files, so a QA run does not overwrite the builder's notes.
const handoffRel = (id, role = 'fe') => `.roadmap/handoff/${id}${role === 'qa' ? '.qa' : ''}.md`;
const handoffPath = (id, role) => path.join(REPO, handoffRel(id, role));
function readHandoff(id, role) { try { return readFileSync(handoffPath(id, role), 'utf8'); } catch { return ''; } }
function handoffPrompt(id, role) {
  const prev = readHandoff(id, role).trim();
  const builder = role === 'qa' ? readHandoff(id, 'fe').split(RUNNER_MARK)[0].trim() : '';
  return `\n\n# Handoff file (write it as you go)
Path: \`${handoffRel(id, role)}\` (git-ignored, on this PC only). This run can stop at any moment (usage limit, timeout, Stop), and the next run may be the other tool (Claude or Cursor) with none of your context. Keep the file current so it can continue without redoing your work:
- Write it as soon as you have read the ticket and made a plan.
- Update it after each finished step and before any long command (build, tests, setup:upgrade, Playwright).
- Rewrite the sections, do not keep a diary. Under 80 lines, English.

Sections: \`## Goal\` (one line) · \`## Plan\` (\`- [x]\` done / \`- [ ]\` to do, in order) · \`## Decisions\` (what you chose and why, Roman's answers) · \`## Files\` (touched or created, what changed) · \`## State\` (what works, what is broken or half done) · \`## Next\` (the exact next step) · \`## Gotchas\` (traps you hit: commands, caches, quirks).
Leave everything from \`${RUNNER_MARK}\` down as it is; the runner writes that part.` +
    (prev ? `\n\n# Handoff from the previous run (read this first, then continue from "Next")\n${prev}` : '') +
    (builder ? `\n\n# The builder's handoff notes (context only, do not edit that file)\n${builder}` : '');
}
/** Replaces the runner part of the handoff file with this run's facts. Returns the agent's part. */
function writeRunnerNotes(id, { runner, role, branch, lines, why, sha }) {
  mkdirSync(path.dirname(handoffPath(id, role)), { recursive: true });
  const agentPart = readHandoff(id, role).split(RUNNER_MARK)[0].trim();
  let stat = '';
  try { if (branch && branch !== BASE_BRANCH && existsBranch(BASE_BRANCH)) stat = git(['diff', '--stat=100', `${BASE_BRANCH}...${branch}`]).trim().split('\n').slice(-20).join('\n'); } catch { /* no diff */ }
  const fence = (x) => '```\n' + x + '\n```';
  const notes = [
    `## Runner notes, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    `${NAME[runner]} ran as the ${ROLES[role]} and stopped: ${why}`,
    sha ? `Unfinished work is committed as ${sha} on \`${branch}\`.` : '',
    stat ? `Changed against ${BASE_BRANCH}:\n${fence(stat)}` : '',
    lines?.length ? `Last agent output:\n${fence(lines.slice(-25).join('\n'))}` : '',
  ].filter(Boolean).join('\n\n');
  writeFileSync(handoffPath(id, role), `${agentPart || `# ${id} handoff\n\nThe agent did not write notes in this run.`}\n\n${RUNNER_MARK}\n${notes}\n`);
  return agentPart;
}
/** Merged into the base branch: keep the notes, out of the way of a reopened ticket's next run. */
function archiveHandoff(id) {
  for (const role of ['fe', 'qa']) {
    try {
      if (!existsSync(handoffPath(id, role))) continue;
      const done = path.join(REPO, '.roadmap', 'handoff', 'done');
      mkdirSync(done, { recursive: true });
      renameSync(handoffPath(id, role), path.join(done, `${id}${role === 'qa' ? '.qa' : ''}-${Date.now()}.md`));
    } catch (e) { warn(`handoff ${id}: ${e.message || e}`); }
  }
}
// Builder run ended without a report: commit what it left on the ticket branch (tracked changes and
// files the run created; .gitignore applies). Only on that branch, never on the base branch. Returns the short sha or null.
function checkpoint(ticketId, branch, why) {
  try {
    if (!branch || branch === 'main' || branch === BASE_BRANCH) return null;
    if (git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() !== branch) return null;
    if (existsSync(path.join(REPO, '.git', 'MERGE_HEAD'))) return null; // half-done merge: preflight aborts it
    git(['add', '-u']);
    const created = [...untracked()].filter((f) => !untrackedAtStart.has(f));
    if (created.length) git(['add', '--', ...created]);
    if (!git(['diff', '--cached', '--name-only']).trim()) return null;
    git(['commit', '--no-verify', '-m', `WIP ${ticketId}: checkpoint, run ended (${why})`]);
    const sha = git(['rev-parse', '--short', 'HEAD']).trim();
    console.log(`runner: ${ticketId} checkpoint ${sha} on ${branch}`);
    return sha;
  } catch (e) { warn(`checkpoint ${ticketId}: ${e.message || e}`); return null; }
}
// Tells the next builder (Claude or Cursor) that the branch already has work, so it continues instead of redoing it.
function resumeNote(branch) {
  try {
    if (!existsBranch(BASE_BRANCH) || !existsBranch(branch)) return '';
    const commits = git(['log', '--oneline', `${BASE_BRANCH}..${branch}`]).trim();
    if (!commits) return '';
    const stat = git(['diff', '--stat', `${BASE_BRANCH}...${branch}`]).trim().split('\n').slice(-25).join('\n');
    return `\n\n# Continue the existing work (do not start over)\nBranch \`${branch}\` already has commits from an earlier run of this ticket ` +
      '(another tool or a run that hit a limit, timed out or was stopped). `WIP ... checkpoint` commits are unfinished work saved by the runner.\n' +
      `Read them first (\`git log ${BASE_BRANCH}..HEAD\`, \`git diff ${BASE_BRANCH}...HEAD\`), check what the scope and QA items still need, and continue from there. ` +
      'Keep the work that is right, fix what is not. Your report lists all commits of this ticket.\n\n' +
      `Commits:\n${commits.split('\n').slice(0, 30).join('\n')}\n\nFiles:\n${stat}`;
  } catch { return ''; }
}
function git(args) { return execFileSync('git', args, { cwd: REPO }).toString(); }
function untracked() { try { return new Set(git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)); } catch { return new Set(); } }
function isAncestor(a, b) { try { git(['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } }
/** A ticket branch cut before the history was squashed shares no commits with the base branch. */
function relatedToBase(branch) { try { git(['merge-base', BASE_BRANCH, branch]); return true; } catch { return false; } }
function rebaseHint(branch) {
  return `Branch \`${branch}\` has no common history with \`${BASE_BRANCH}\` (it was cut before the history was squashed; the old tip is the tag \`archive/pre-squash-main\`), ` +
    `so it cannot be merged or updated from \`${BASE_BRANCH}\`. Rebase it first: \`git rebase --onto ${BASE_BRANCH} archive/pre-squash-main ${branch}\`.`;
}
/**
 * Bring the local base branch up to date with BASE_REMOTE before a branch is cut, updated or merged.
 * Never merges or forces: a local base ahead of the remote (merges not pushed yet) is kept as it is,
 * a base that diverged from the remote throws so the ticket is blocked with the reason.
 */
function freshBase() {
  if (!hasRemote(BASE_REMOTE)) { warn(`remote \`${BASE_REMOTE}\` not found: the base branch is not refreshed`); return; }
  try { git(['fetch', BASE_REMOTE]); } catch { return; /* offline: work from the local base */ }
  const remoteRef = `${BASE_REMOTE}/${BASE_BRANCH}`;
  if (!existsBranch(`refs/remotes/${remoteRef}`)) return;
  if (!existsBranch(`refs/heads/${BASE_BRANCH}`)) { git(['branch', '--track', BASE_BRANCH, remoteRef]); return; }
  if (isAncestor(remoteRef, BASE_BRANCH)) return; // up to date, or local is ahead
  if (!isAncestor(BASE_BRANCH, remoteRef)) {
    throw new Error(`Local \`${BASE_BRANCH}\` and \`${remoteRef}\` have diverged. Fix it by hand (git log ${BASE_BRANCH}..${remoteRef}), then retry.`);
  }
  if (git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() === BASE_BRANCH) git(['merge', '--ff-only', remoteRef]);
  else git(['branch', '-f', BASE_BRANCH, remoteRef]);
}
/**
 * Takes the base branch into the checked-out ticket branch. A conflict in the built styles.css alone is solved here,
 * as on Done. Returns null, or the error (with `conflicts`) after leaving the branch as it was.
 */
async function takeBase(t, branch) {
  try {
    const { rebuilt } = mergeRebuilding({ repo: REPO, ref: BASE_BRANCH, message: `Merge ${BASE_BRANCH} into ${branch}`, rebuild: THEME_CSS });
    if (rebuilt) {
      await cli(['log', t.id, '--who', 'watcher', '--kind', 'log', '--text',
        `Took \`${BASE_BRANCH}\` into \`${branch}\`. Only the built styles.css conflicted, so it was built again from the merged sources.`]).catch(warn);
    }
    return null;
  } catch (e) {
    warn(`${t.id}: \`${BASE_BRANCH}\` did not merge into ${branch}: ${e.message || e}`);
    return e;
  }
}
// After a branch switch: generated interceptors / extension attributes and caches belong to the old
// code (e.g. CartExtension without a new attribute -> 500 on every logged-in page). Clear them.
function refreshMagento() {
  if (!stackUp()) return;
  try {
    execFileSync('docker', ['exec', '-u', 'magento', 'elme_php', 'bash', '-c',
      'rm -rf generated/code/* generated/metadata/* && bin/magento cache:flush >/dev/null'], { timeout: 180_000 });
  } catch (e) { warn(`refresh magento: ${e.message || e}`); }
}
function stackUp() { return execFileSync('docker', ['ps', '--format', '{{.Names}}']).toString().includes('elme_php'); }
// The agent spawns shells and node; kill the whole process group, not just the CLI.
function killTree(child) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 10_000).unref();
}
function existsBranch(b) { try { git(['rev-parse', '--verify', '--quiet', b]); return true; } catch { return false; } }
function hasRemote(name) {
  try { return git(['remote']).split('\n').map((s) => s.trim()).includes(name); }
  catch { return false; }
}
function modelOf(args) {
  const i = args.findIndex((a) => a === '--model' || a.startsWith('--model='));
  if (i < 0) return null;
  return args[i].includes('=') ? args[i].split('=')[1] : args[i + 1] || null;
}
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 4).join('-'); }
function warn(e) { console.warn(`runner: ${e.message || e}`); }
function loadEnv(url) {
  if (!existsSync(url)) return;
  for (const line of readFileSync(url, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1] in process.env) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}
