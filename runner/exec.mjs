// Commands for the runner without blocking it: several projects run at once, and a 5-minute build or a hung
// `git fetch` in one of them must not stop the heartbeat, the live output or Stop of the others.
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

/**
 * Runs a command and resolves with its trimmed stdout. Rejects on a non-zero exit, a spawn error (missing binary)
 * or the timeout; the error carries `stderr`, `stdout` and `code`. Settles exactly once.
 */
export function run(cmd, args = [], { cwd, timeout = 3 * 60_000, input, env } = {}) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let settled = false;
    let timer = null;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (e) { settle(reject, e); return; }
    child.stdout.on('data', (b) => { if (out.length < 64 * 1024 * 1024) out += b; });
    child.stderr.on('data', (b) => { if (err.length < 1024 * 1024) err += b; });
    child.on('error', (e) => { e.stderr = err; settle(reject, e); });
    child.on('close', (code, signal) => {
      if (code === 0) return settle(resolve, out.trimEnd()); // not trim(): porcelain lines start with a space
      const e = new Error(`${path.basename(cmd)} ${args.slice(0, 3).join(' ')}: ${(err || out).trim().split('\n').filter(Boolean).slice(-4).join(' | ') || `exit ${code ?? signal}`}`);
      Object.assign(e, { code, signal, stderr: err, stdout: out });
      settle(reject, e);
    });
    if (timeout) timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } settle(reject, Object.assign(new Error(`${path.basename(cmd)} ${args[0] || ''} timed out after ${Math.round(timeout / 1000)} s`), { timedOut: true })); }, timeout);
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

/** git in one folder: `git(args)` → stdout, `ok(args)` → true/false. */
export function gitIn(dir, { timeout = 3 * 60_000 } = {}) {
  const git = (args, opts = {}) => run('git', args, { cwd: dir, timeout, ...opts });
  const ok = (args) => git(args).then(() => true, () => false);
  return { git, ok, dir };
}

/** Absolute path of a program: as given when it has a slash, else the first match on PATH (plus the usual user bins). */
export function resolveBin(name, extraDirs = []) {
  if (!name) return null;
  if (name.includes('/')) return isExec(name) ? name : null;
  const dirs = [...(process.env.PATH || '').split(':'), ...extraDirs].filter(Boolean);
  for (const d of dirs) { const p = path.join(d, name); if (isExec(p)) return p; }
  return null;
}
function isExec(p) { try { accessSync(p, constants.X_OK); return true; } catch { return false; } }
