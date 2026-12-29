import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('Settings over the page', () => {
  const kept = new Map<string, string>();
  beforeEach(() => {
    kept.clear();
    vi.resetModules();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('window', Object.assign(new EventTarget(), { innerWidth: 1440, sessionStorage }));
  });
  const load = () => import('../src/lib/client/settings-window');

  it('opens at the part its link names', async () => {
    const { settingsPart, openSettings } = await load();
    expect(settingsPart('/app/settings')).toBe('');
    expect(settingsPart('/app/settings#updates')).toBe('#updates');
    expect(settingsPart('https://wren.example/app/settings?tab=models#usage-limits')).toBe('?tab=models#usage-limits');
    expect(settingsPart('/app/settings?next=//evil.example')).toBe('');
    expect(openSettings('/app/settings?tab=models#usage-limits')).toBe(true);
    expect(kept.get('wren-settings')).toBe('?tab=models#usage-limits');
  });
  it('stays at the part that is open when a plain link leads to it again', async () => {
    const { openSettings, closeSettings } = await load();
    openSettings('/app/settings?tab=security');
    openSettings();
    expect(kept.get('wren-settings')).toBe('?tab=security');
    closeSettings();
    expect(kept.has('wren-settings')).toBe(false);
    openSettings();
    expect(kept.get('wren-settings')).toBe('');
  });
  it('is a page where there is no room for it', async () => {
    Object.assign(window, { innerWidth: 390 });
    const { openSettings } = await load();
    expect(openSettings('/app/settings#updates')).toBe(false);
    expect(kept.size).toBe(0);
  });
  it('restores a tab at phone width as the requested page, only once', async () => {
    kept.set('wren-settings', '?tab=models#usage-limits');
    Object.assign(window, { innerWidth: 390, location: { pathname: '/app/tasks' } });
    const { takeSettingsPage } = await load();
    expect(takeSettingsPage()).toBe('/app/settings?tab=models#usage-limits');
    expect(takeSettingsPage()).toBeNull();
    expect(kept.has('wren-settings')).toBe(false);
  });
  it('keeps a window on desktop and never replaces a specific phone Settings link with it', async () => {
    kept.set('wren-settings', '');
    const { takeSettingsPage } = await load();
    expect(takeSettingsPage()).toBeNull();
    expect(kept.has('wren-settings')).toBe(true);
    Object.assign(window, { innerWidth: 390, location: { pathname: '/app/settings' } });
    expect(takeSettingsPage()).toBeNull();
    expect(kept.has('wren-settings')).toBe(false);
  });
});
