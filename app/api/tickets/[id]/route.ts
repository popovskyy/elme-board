import { handle, scoped } from '@/lib/http';
import { NotFoundError, Ticket } from '@/lib/store';

type Ctx = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  return handle(async () => {
    const { store } = await scoped(req);
    const t = await store.getTicket(id);
    if (!t) throw new NotFoundError(`No ticket ${id}`);
    return t;
  });
}

// Body: { patch: Partial<Ticket>, ifVersion?: number }. The page computes the patch with lib/logic.mjs.
export async function PATCH(req: Request, { params }: Ctx) {
  const { id } = await params;
  const { patch, ifVersion } = (await req.json()) as { patch: Partial<Ticket>; ifVersion?: number };
  return handle(async () => {
    const { project, store } = await scoped(req);
    if (patch.repo && !project.repos.some((r) => r.key === patch.repo)) throw new Error(`No repo ${patch.repo} in ${project.name}`);
    if (patch.kind && !project.kinds.some((k) => k.id === patch.kind)) throw new Error(`No kind ${patch.kind} in ${project.name}`);
    return store.patchTicket(id, { ...patch, updatedAt: patch.updatedAt ?? Date.now() }, ifVersion);
  });
}
