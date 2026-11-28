import { requireUser } from '@/lib/auth';
import { exportStream } from '@/lib/export';
import { route } from '@/lib/http';

export const maxDuration = 300;

// "Export your data": a download of everything the account's pages show (lib/export.ts), as wren-export-<date>.json.gz.
export const GET = route(async (req) => {
  const user = await requireUser(req);
  const day = new Date().toISOString().slice(0, 10);
  return new Response(exportStream(user.id), {
    headers: {
      'content-type': 'application/gzip',
      'content-disposition': `attachment; filename="wren-export-${day}.json.gz"`,
      'cache-control': 'private, no-store',
    },
  });
});
