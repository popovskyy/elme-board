import { handle, scoped } from '@/lib/http';
import { Ticket } from '@/lib/store';
import { buildDigest, dateIn, dayRange, shiftDate } from '@/lib/digest.mjs';
import { repoOf } from '@/lib/projects.mjs';

export const dynamic = 'force-dynamic';

// GET /api/digest?project=<id>&date=YYYY-MM-DD: the daily update for one calendar day in the project's time zone, as
// copy-ready text in English and Ukrainian. Without a date: yesterday. Computed from the ticket logs on each call.
export async function GET(req: Request) {
  const asked = new URL(req.url).searchParams.get('date');
  return handle(async () => {
    const { project, store } = await scoped(req);
    const tz = project.timezone || 'Europe/Kyiv';
    const today = dateIn(tz, Date.now());
    const date = asked || shiftDate(today, -1);
    const { from, to } = dayRange(date, tz);
    if (date > today) throw new Error('That day has not happened yet');
    const logs = await store.logsBetween(from, to);
    const tickets: Record<string, Ticket> = {};
    await Promise.all(Object.keys(logs).map(async (id) => { const t = await store.getTicket(id); if (t && !t.archived) tickets[id] = t; }));
    return buildDigest(tickets, logs, date, today, { title: project.digestTitle || project.name, base: repoOf(project, null)?.baseBranch || 'main' });
  });
}
