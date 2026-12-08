import { handle } from '@/lib/http';
import { getStore, NotFoundError, Project, RepoConfig } from '@/lib/store';
import { normalizeProject } from '@/lib/projects.mjs';
import { checkRepos } from '@/lib/project-check';

type Ctx = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: Ctx) {
  const { id } = await params;
  return handle(async () => {
    const p = await getStore().getProject(id);
    if (!p) throw new NotFoundError(`No project ${id}`);
    return p;
  });
}

// Body: { patch: Partial<Project>, ifVersion?: number }. Repo fields the page does not edit (afterChange, rebuildOnConflict)
// are kept: an incoming repo is merged over the stored one with the same key.
export async function PATCH(req: Request, { params }: Ctx) {
  const { id } = await params;
  const { patch, ifVersion } = (await req.json()) as { patch: Partial<Project>; ifVersion?: number };
  return handle(async () => {
    const store = getStore();
    const cur = await store.getProject(id);
    if (!cur) throw new NotFoundError(`No project ${id}`);
    const repos = patch.repos
      ? patch.repos.map((r) => ({ ...(cur.repos.find((x) => x.key === r.key) || {}), ...r }) as RepoConfig)
      : cur.repos;
    const next = normalizeProject({ ...cur, ...patch, theme: { ...cur.theme, ...(patch.theme || {}) }, repos }, { id });
    if (patch.repos) {
      const problems = checkRepos(next);
      if (problems.length) throw new Error(problems.join('\n'));
    }
    return store.patchProject(id, next, ifVersion);
  });
}
