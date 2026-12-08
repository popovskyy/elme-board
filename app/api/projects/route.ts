import { handle } from '@/lib/http';
import { getStore } from '@/lib/store';
import { normalizeProject } from '@/lib/projects.mjs';
import { checkRepos } from '@/lib/project-check';

export const dynamic = 'force-dynamic';

// GET /api/projects: every project, for the switcher.
export async function GET() {
  return handle(async () => ({ projects: await getStore().listProjects() }));
}

// POST /api/projects: a new project. Repo paths are checked on this PC before it is saved.
export async function POST(req: Request) {
  const input = await req.json().catch(() => null);
  return handle(async () => {
    const p = normalizeProject(input);
    const problems = checkRepos(p);
    if (problems.length) throw new Error(problems.join('\n'));
    return getStore().createProject(p);
  });
}
