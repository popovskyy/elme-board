import { handle, scoped } from '@/lib/http';
import { planeClient, planeConfig, sendToPlane } from '@/lib/plane.mjs';
import type { Ticket } from '@/lib/store';

export const dynamic = 'force-dynamic';

// POST /api/plane/send?project=<id> { ids: string[], edits?: {[id]: {name, description}}, dryRun?: boolean }
// Sends the tickets to the Plane project linked in the project settings: a title and a short description each.
// dryRun says what would happen and writes nothing. Each sent ticket keeps the Plane item it went to (ticket.plane).
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { ids?: string[]; edits?: Record<string, { name?: string; description?: string }>; dryRun?: boolean };
  return handle(async () => {
    const { project, store } = await scoped(req);
    const ids = [...new Set((body.ids || []).filter((x) => typeof x === 'string'))].slice(0, 300);
    if (!ids.length) throw new Error('No tickets chosen');
    const tickets: Ticket[] = [];
    for (const id of ids) {
      const t = await store.getTicket(id);
      if (!t) throw new Error(`No ticket ${id} in ${project.name}`);
      tickets.push(t);
    }
    const cfg = planeConfig();
    const results = await sendToPlane(planeClient(cfg), cfg, {
      planeProjectId: project.plane?.projectId || '', project, tickets, edits: body.edits || {}, dryRun: !!body.dryRun,
    });
    if (!body.dryRun) {
      for (const r of results) if (r.plane) await store.patchTicket(r.ticketId, { plane: r.plane });
    }
    return { dryRun: !!body.dryRun, plane: project.plane, results };
  });
}
