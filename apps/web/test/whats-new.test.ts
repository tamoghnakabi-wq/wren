import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundledReleaseNotes, recentReleases } from '../src/lib/releases';
import { highestVersion, partitionReleases, type ReleaseEntry } from '../src/lib/whats-new';

const sample: ReleaseEntry[] = [
  { version: '0.1.60', name: 'Wren 0.1.60', notes: '- Added What’s new dialog.' },
  { version: '0.1.59', name: 'Wren 0.1.59', notes: '- Automatic AI account pickup.' },
  { version: '0.1.58', name: 'Wren 0.1.58', notes: '- Audit #5 security fixes.' },
];

describe("What's new partitioning", () => {
  it('picks the highest valid semver version across candidates', () => {
    expect(highestVersion(null, undefined, 'bad', '0.1.58', '0.1.60', '0.1.59')).toBe('0.1.60');
    expect(highestVersion('', 'not-a-version')).toBeNull();
  });

  it('auto-opens after a desktop update and highlights every skipped release up to installedVersion', () => {
    const r = partitionReleases({ releases: sample, installedVersion: '0.1.60', seenVersion: '0.1.58', onboarded: true });
    expect(r.shouldAutoOpen).toBe(true);
    expect(r.hasUnread).toBe(true);
    expect(r.currentVersion).toBe('0.1.60');
    expect(r.fresh.map((x) => x.version)).toEqual(['0.1.60', '0.1.59']);
    expect(r.earlier.map((x) => x.version)).toEqual(['0.1.58']);
    expect(r.pendingUpdate).toBeNull();
  });

  it('does not auto-open before the desktop app actually installs a newer available version', () => {
    const r = partitionReleases({ releases: sample, installedVersion: '0.1.59', seenVersion: '0.1.59', onboarded: true });
    expect(r.shouldAutoOpen).toBe(false);
    expect(r.hasUnread).toBe(false);
    expect(r.currentVersion).toBe('0.1.59');
    expect(r.fresh.map((x) => x.version)).toEqual(['0.1.59']);
    expect(r.earlier.map((x) => x.version)).toEqual(['0.1.58']);
    expect(r.pendingUpdate?.version).toBe('0.1.60');
  });

  it('stays quiet for brand-new signups during onboarding, but auto-opens once for existing users upgrading into the feature', () => {
    const brandNew = partitionReleases({ releases: sample, installedVersion: '0.1.60', seenVersion: null, onboarded: false });
    expect(brandNew.shouldAutoOpen).toBe(false);
    expect(brandNew.hasUnread).toBe(false);

    const existing = partitionReleases({ releases: sample, installedVersion: '0.1.60', seenVersion: null, onboarded: true });
    expect(existing.shouldAutoOpen).toBe(true);
    expect(existing.fresh.map((x) => x.version)).toEqual(['0.1.60']);
    expect(existing.earlier.map((x) => x.version)).toEqual(['0.1.59', '0.1.58']);
  });

  it('counts only listed notes as read while the list is behind the installed version', () => {
    // 0.1.61 was installed within minutes of its release; the list still ends at 0.1.60.
    const behind = partitionReleases({ releases: sample, installedVersion: '0.1.61', seenVersion: '0.1.60', onboarded: true });
    expect(behind).toMatchObject({ currentVersion: '0.1.61', shownVersion: '0.1.60', shouldAutoOpen: false });
    const later = partitionReleases({
      releases: [{ version: '0.1.61', name: 'Wren 0.1.61', notes: '- Undo.' }, ...sample],
      installedVersion: '0.1.61',
      seenVersion: behind.shownVersion,
      onboarded: true,
    });
    expect(later).toMatchObject({ shouldAutoOpen: true, shownVersion: '0.1.61' });
    expect(later.fresh.map((x) => x.version)).toEqual(['0.1.61']);
  });

  it('works on the web without an installed desktop version', () => {
    const r = partitionReleases({ releases: sample, seenVersion: '0.1.59', onboarded: true });
    expect(r.shouldAutoOpen).toBe(true);
    expect(r.currentVersion).toBe('0.1.60');
    expect(r.fresh.map((x) => x.version)).toEqual(['0.1.60']);
    expect(r.pendingUpdate).toBeNull();
  });
});

describe('bundled release notes', () => {
  it('loads plain-semver release markdown files newest first', () => {
    const notes = bundledReleaseNotes(resolve(process.cwd(), '../../releases'));
    expect(notes.length).toBeGreaterThan(10);
    expect(notes[0]!.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(notes.some((n) => n.version === '0.1.59')).toBe(true);
  });

  afterEach(() => void vi.unstubAllGlobals());
  it('leaves out notes written ahead of their release, until it is out', async () => {
    const [latest, before] = bundledReleaseNotes(resolve(process.cwd(), '../../releases'));
    const github = (versions: string[]) => vi.stubGlobal('fetch', async () => Response.json(versions.map((v) => ({ tag_name: `v${v}`, body: '', draft: false }))));
    const bundledDir = resolve(process.cwd(), '../../releases');
    github([before!.version]);
    expect((await recentReleases(5, { bundledDir }))[0]!.version).toBe(before!.version);
    // A computer already runs it: it is out, whatever the saved list says.
    expect((await recentReleases(5, { bundledDir, installed: latest!.version }))[0]!.version).toBe(latest!.version);
    expect((await recentReleases(5, { bundledDir, installed: before!.version }))[0]!.version).toBe(before!.version);
    github([latest!.version, before!.version]);
    expect((await recentReleases(5, { bundledDir }))[0]!.version).toBe(latest!.version);
    // GitHub not answering: the bundled notes, as they are.
    vi.stubGlobal('fetch', async () => new Response('', { status: 403 }));
    expect((await recentReleases(5, { bundledDir }))[0]!.version).toBe(latest!.version);
  });
});
