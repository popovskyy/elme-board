import { handle, requireToken, scoped } from '@/lib/http';

export const dynamic = 'force-dynamic';

// GET /api/runner/merge?project=<id> → done tickets whose branch Roman asked to merge into its base branch, and the project.
export async function GET(req: Request) {
  const denied = requireToken(req);
  if (denied) return denied;
  return handle(async () => {
    const { project, store } = await scoped(req);
    return { project, tickets: await store.mergeTickets() };
  });
}
