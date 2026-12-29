import { api } from './api';
import { desktop } from './desktop';

/**
 * Inside the desktop app: link this computer to whoever is using it. The app then asks natively, so nothing on a page
 * can do this alone; the answer shows in the app's status.
 */
export async function linkThisComputer(): Promise<void> {
  const d = desktop();
  if (!d) return;
  const { userCode } = await d.link();
  await api('/api/devices/approve', { body: { code: userCode } });
}
