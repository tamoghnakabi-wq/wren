import { json } from '@/lib/http';
import { latestRelease, recentReleases } from '@/lib/releases';

export async function GET() {
  const [r, recent] = await Promise.all([latestRelease(), recentReleases(15)]);
  return json(r ? { available: true, ...r, recent } : { available: false, recent }, { headers: { 'cache-control': 'public, s-maxage=300, stale-while-revalidate=600' } });
}
