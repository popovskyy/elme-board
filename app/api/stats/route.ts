import { handle, scoped } from '@/lib/http';

export const dynamic = 'force-dynamic';

const DAYS = 90;

// GET /api/stats?project=<id>: run history for the Insights tab, without output lines. Asked for only when that tab opens.
export async function GET(req: Request) {
  return handle(async () => ({ days: DAYS, runs: await (await scoped(req)).store.runStats(Date.now() - DAYS * 24 * 60 * 60 * 1000), serverNow: Date.now() }));
}
