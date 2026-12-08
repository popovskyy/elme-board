// Async front of release-job.mjs: same results and errors as releaseTicket / mergeRebuilding, without blocking.
import { run } from './exec.mjs';

const JOB = new URL('./release-job.mjs', import.meta.url).pathname;

async function job(op, opts) {
  const out = await run(process.execPath, [JOB], { input: JSON.stringify({ op, opts }), timeout: 20 * 60_000 });
  const r = JSON.parse(out);
  if (r.ok) return r.result;
  throw Object.assign(new Error(r.message), { conflicts: r.conflicts });
}

/** releaseTicket in a child process. `rebuild` is data: {file, cmd, cwd}. */
export const releaseAsync = (opts) => job('release', opts);
/** mergeRebuilding in a child process. Throws with `conflicts` like the original. */
export const mergeAsync = (opts) => job('merge', opts);
