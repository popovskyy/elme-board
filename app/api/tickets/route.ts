import { handle, scoped } from '@/lib/http';
import { NewTicket } from '@/lib/store';
import { DEFAULT_KINDS } from '@/lib/projects.mjs';

// POST /api/tickets?project=<id>: Roman adds a ticket from the board. Kinds and repos are the project's.
export async function POST(req: Request) {
  const input = (await req.json()) as NewTicket;
  return handle(async () => {
    const { project, store } = await scoped(req);
    const kinds = (project.kinds?.length ? project.kinds : DEFAULT_KINDS).map((k) => k.id);
    if (!input.title?.trim()) throw new Error('Title is required');
    if (!kinds.includes(input.kind)) throw new Error(`Kind must be ${kinds.join(', ')}`);
    if (input.repo && !project.repos.some((r) => r.key === input.repo)) throw new Error(`No repo ${input.repo} in ${project.name}`);
    return store.createTicket({
      ...input,
      qa: (input.qa || []).map((q) => String(q).trim()).filter(Boolean),
      deps: (input.deps || []).filter(Boolean),
    });
  });
}
