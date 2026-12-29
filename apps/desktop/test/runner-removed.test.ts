import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const saved: unknown[] = [];
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, dialog: {}, Notification: { isSupported: () => false }, safeStorage: {}, desktopCapturer: {}, screen: {} }));
let token = 'tok-old';
vi.mock('../src/main/config', async (orig) => ({
  ...(await orig<typeof import('../src/main/config')>()),
  loadDevice: () => (token ? { token, deviceId: 'd', channel: 'c', supabase: { url: 'u', key: 'k' }, appUrl: 'x' } : null),
  saveDevice: (d: unknown) => {
    saved.push(d);
    if (d === null) token = '';
  },
  loadPolicy: () => ({ folders: [], shell: false, browser: false, screen: false, remoteApprovals: true, localModelUrl: '', launchAtLogin: false }),
}));
vi.mock('../src/main/capabilities', () => ({ detect: async () => ({}) }));
let onHeartbeat: () => unknown;
const limits = vi.hoisted(() => vi.fn());
vi.mock('../src/main/plan-limits', () => ({ planLimits: limits }));
const posts: string[] = [];
vi.mock('../src/main/api', async (orig) => {
  const real = await orig<typeof import('../src/main/api')>();
  return {
    ...real,
    deviceJson: async (path: string) => {
      posts.push(path);
      const reply = onHeartbeat();
      if (reply) return reply;
      throw new real.ApiError('This device is not linked or was removed.', 401, 'device_revoked');
    },
  };
});
const { DeviceRunner } = await import('../src/main/runner');

// W-149: removed from the account on the web, the computer stops its tasks, not just its polling.
describe('a computer removed from the account', () => {
  beforeEach(() => {
    token = 'tok-old';
    saved.length = posts.length = 0;
    onHeartbeat = () => undefined;
  });

  it('stops its running tasks and drops the dead sign-in', async () => {
    const runner = new DeviceRunner(() => {}, () => {});
    runner.state.account = { name: 'Old account' };
    runner.state.deviceName = 'Previous Mac';
    const task = new AbortController();
    (runner as unknown as { active: Map<string, AbortController> }).active.set('run-1', task);
    await runner.tick();
    expect(task.signal.aborted).toBe(true);
    expect(saved).toEqual([null]);
    expect(runner.state.account).toBeUndefined();
    expect(runner.state.deviceName).toBeUndefined();
  });

  it('leaves a link made while the request was out alone', async () => {
    const runner = new DeviceRunner(() => {}, () => {});
    const task = new AbortController();
    (runner as unknown as { active: Map<string, AbortController> }).active.set('run-2', task);
    onHeartbeat = () => { token = 'tok-new'; }; // linked again meanwhile
    await runner.tick();
    expect(task.signal.aborted).toBe(false);
    expect(saved).toEqual([]);
    expect(runner.state.lastError).toBeUndefined();
  });

  it('ignores a successful heartbeat from a previous link, including its work', async () => {
    const runner = new DeviceRunner(() => {}, () => {});
    const task = new AbortController();
    (runner as unknown as { active: Map<string, AbortController> }).active.set('run-2', task);
    onHeartbeat = () => {
      token = 'tok-new';
      return { account: { name: 'Old account' }, device: { name: 'Old Mac' }, work: [{ id: 'run-2', cancel: true }] };
    };
    await runner.tick();
    expect(task.signal.aborted).toBe(false);
    expect(runner.state.account).toBeUndefined();
  });

  it('does not send limits to a new link if it changed during the local lookup', async () => {
    const runner = new DeviceRunner(() => {}, () => {});
    limits.mockImplementationOnce(async () => {
      token = 'tok-new';
      return { apps: [] };
    });
    onHeartbeat = () => ({ device: { name: 'Mac' }, wants: { planLimits: true }, work: [] });
    await runner.tick();
    expect(limits).toHaveBeenCalledOnce();
    expect(posts).toEqual(['/api/device/heartbeat']);
  });
});
