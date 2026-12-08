// A run still "running" when the runner starts has no process behind it: it belonged to the runner before this one,
// and a reboot or a crash gave that one no chance to close it. The board would show it as live for good.
// Call before the first run is started, so a run of this runner can never be among them.

/** Returns the ticket ids of the closed runs. Throws while the board does not answer: try again later. */
export async function closeOrphanRuns(api, { warn = () => {}, now = Date.now } = {}) {
  const { runs } = await api('/api/board');
  const closed = [];
  for (const listed of Object.values(runs || {}).filter((r) => r.status === 'running')) {
    try {
      const run = await api(`/api/runs/${listed.id}`); // the list carries only the last output lines
      await api(`/api/runs/${run.id}`, {
        method: 'PATCH',
        body: {
          status: 'stopped',
          // The runner reports every few seconds while a run lives, so the last report is when it ended.
          endedAt: run.seenAt || now(),
          lastLines: [...(run.lastLines || []), 'Closed when the runner started: the process behind this run was gone.'],
        },
      });
      closed.push(run.ticketId);
    } catch (e) { warn(`could not close the old run of ${listed.ticketId}: ${e.message || e}`); }
  }
  return closed;
}
