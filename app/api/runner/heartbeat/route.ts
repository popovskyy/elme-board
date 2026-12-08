import { handle, requireToken } from '@/lib/http';
import { getStore, RunnerStatus } from '@/lib/store';

export const dynamic = 'force-dynamic';

// POST {host, slots: {project: ticket|null}, limitedUntil, pendingReports}. A runner from before projects sends {host, busyWith}.
export async function POST(req: Request) {
  const denied = requireToken(req);
  if (denied) return denied;
  const body = (await req.json()) as Partial<RunnerStatus> & { host: string };
  return handle(async () => {
    await getStore().heartbeat({
      lastSeenAt: Date.now(), host: body.host, busyWith: body.busyWith ?? null,
      slots: body.slots as RunnerStatus['slots'], limitedUntil: body.limitedUntil || {},
      pendingReports: Number(body.pendingReports) || 0,
      stashes: body.stashes && typeof body.stashes === 'object' ? body.stashes : undefined,
    });
    return { ok: true };
  });
}

// GET: the last heartbeat, so a restarted runner remembers the usage limit.
export async function GET(req: Request) {
  const denied = requireToken(req);
  if (denied) return denied;
  return handle(async () => ({ status: await getStore().getRunnerStatus(), serverNow: Date.now() }));
}
