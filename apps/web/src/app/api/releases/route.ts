import { json } from '@/lib/http';
import { latestRelease, recentReleases } from '@/lib/releases';
import { highestVersion } from '@/lib/whats-new';

/** `?installed=<version>`: the desktop app asks with its own version, so a copy saved before that release isn't its answer. */
export async function GET(req: Request) {
  const installed = highestVersion(new URL(req.url).searchParams.get('installed'));
  const [r, recent] = await Promise.all([latestRelease(), recentReleases(15, { installed })]);
  const behind = !!installed && !recent.some((x) => x.version === installed);
  return json(r ? { available: true, ...r, recent } : { available: false, recent }, {
    headers: { 'cache-control': behind ? 'public, s-maxage=30' : 'public, s-maxage=300, stale-while-revalidate=600' },
  });
}
