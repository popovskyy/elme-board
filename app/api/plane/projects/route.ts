import { handle } from '@/lib/http';
import { planeClient, planeConfig } from '@/lib/plane.mjs';

export const dynamic = 'force-dynamic';

// GET /api/plane/projects: the Plane projects the PC's key can see, for the project settings. The key never leaves the PC.
export async function GET() {
  return handle(async () => {
    const cfg = planeConfig();
    if (!cfg.key) return { configured: false, url: cfg.url, workspace: cfg.workspace, projects: [] };
    const projects = (await planeClient(cfg).projects()).filter((p) => !p.archived_at)
      .map((p) => ({ id: p.id, name: p.name, identifier: p.identifier }));
    return { configured: true, url: cfg.url, workspace: cfg.workspace, projects };
  });
}
