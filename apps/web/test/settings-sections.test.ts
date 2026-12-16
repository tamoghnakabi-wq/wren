import { describe, expect, it } from 'vitest';
import { resolveSettingsTarget, searchSettings, visibleTabs } from '../src/lib/client/settings-sections';

describe('Settings two-pane categories and deep links', () => {
  it('includes This computer only on desktop', () => {
    expect(visibleTabs(false).map((t) => t.id)).toEqual(['general', 'models', 'notifications', 'permissions', 'security']);
    expect(visibleTabs(true).map((t) => t.id)).toEqual(['general', 'models', 'notifications', 'computer', 'permissions', 'security']);
  });

  it('resolves legacy and new hash anchors to the right category', () => {
    expect(resolveSettingsTarget('#updates', '', true)).toEqual({ tab: 'computer', sectionId: 'updates' });
    expect(resolveSettingsTarget('#updates', '', false)).toEqual({ tab: 'general', sectionId: null });
    expect(resolveSettingsTarget('#model-access', '', false)).toEqual({ tab: 'models', sectionId: 'model-access' });
    expect(resolveSettingsTarget('#local-model', '', true)).toEqual({ tab: 'models', sectionId: 'local-model' });
    expect(resolveSettingsTarget('#permissions', '', false)).toEqual({ tab: 'permissions', sectionId: 'permissions' });
    expect(resolveSettingsTarget('#security', '', false)).toEqual({ tab: 'security', sectionId: 'security' });
    expect(resolveSettingsTarget('', '?tab=notifications', false)).toEqual({ tab: 'notifications', sectionId: null });
    expect(resolveSettingsTarget('', '?tab=computer', false)).toEqual({ tab: 'general', sectionId: null });
    expect(resolveSettingsTarget('', '?tab=unknown', true)).toEqual({ tab: 'general', sectionId: null });
  });

  it('searches across visible categories and hides desktop-only settings on web', () => {
    expect(searchSettings('', true)).toEqual([]);
    const ollamaDesktop = searchSettings('ollama', true);
    expect(ollamaDesktop.map((x) => x.id)).toContain('local-model');
    expect(searchSettings('ollama', false)).toEqual([]);

    const theme = searchSettings('dark theme', false);
    expect(theme[0]?.id).toBe('appearance');

    const mfa = searchSettings('password 2fa', false);
    expect(mfa[0]?.id).toBe('security');

    const updates = searchSettings('restart update', true);
    expect(updates[0]?.id).toBe('updates');
  });
});
