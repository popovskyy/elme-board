import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { ConflictError, getStore, NotFoundError, Project, ProjectStore, Store } from './store';
import { DEFAULT_PROJECT, PROJECT_ID_RE } from './projects.mjs';

/** Constant-time string compare: a timing difference must not tell how much of a token was right. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Machine calls (runner, CLI) send `Authorization: Bearer <BOARD_TOKEN>`.
// Browser calls are protected by the login cookie (middleware.ts). Local dev without BOARD_TOKEN set: everything is allowed.
export function requireToken(req: Request): NextResponse | null {
  const token = process.env.BOARD_TOKEN;
  if (!token) return null;
  return sameSecret(req.headers.get('authorization') || '', `Bearer ${token}`)
    ? null
    : NextResponse.json({ error: 'unauthorized' }, { status: 401 });
}

/** The project a request is about: ?project=<id>, else Elme (old CLI, agents and runners send none). Throws NotFoundError. */
export function projectId(req: Request): string {
  const id = new URL(req.url).searchParams.get('project') || DEFAULT_PROJECT;
  if (!PROJECT_ID_RE.test(id)) throw new NotFoundError(`No project ${id}`);
  return id;
}

/** The project and its scoped store. Call inside handle(), so an unknown project answers 404. */
export async function scoped(req: Request): Promise<{ project: Project; store: ProjectStore; root: Store }> {
  const id = projectId(req);
  const root = getStore();
  const project = await root.getProject(id);
  if (!project) throw new NotFoundError(`No project ${id}`);
  return { project, store: root.project(id), root };
}

export async function handle<T>(fn: () => Promise<T>) {
  try {
    return NextResponse.json(await fn());
  } catch (e) {
    if (e instanceof ConflictError) return NextResponse.json({ error: 'conflict', current: e.current }, { status: 409 });
    if (e instanceof NotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    return NextResponse.json({ error: (e as Error).message || 'error' }, { status: 400 });
  }
}
