// The git work of Done and of "take the base into the ticket branch", in a process of its own: it may build css for
// minutes with synchronous calls, and the runner must keep answering for the other projects meanwhile.
// stdin: {op: 'release'|'merge', opts}, opts.rebuild as data ({file, cmd, cwd}). stdout: one JSON line.
import { releaseTicket, mergeRebuilding, rebuildFrom } from './release.mjs';

let text = '';
for await (const chunk of process.stdin) text += chunk;
const { op, opts } = JSON.parse(text);
const o = { ...opts, rebuild: rebuildFrom(opts.rebuild) };
try {
  const result = op === 'release' ? releaseTicket(o) : mergeRebuilding(o);
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, message: String(e.message || e), conflicts: e.conflicts || [] }));
}
