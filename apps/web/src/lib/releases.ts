import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compareVersions } from '@wren/core';
import { env } from './env';
import { highestVersion } from './whats-new';

// Desktop releases live on GitHub Releases of the public source repo. Each
// release carries installers plus `wren-update.json`, a manifest whose entries
// are signed with the updater's ed25519 key (verified by the desktop app).

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface UpdateEntry {
  url: string;
  sha256: string;
  size: number;
  signature: string;
}

export interface ReleaseNote {
  version: string;
  name: string;
  notes: string;
  publishedAt?: string;
  htmlUrl?: string;
}

export interface Release {
  version: string;
  name: string;
  notes: string;
  publishedAt: string;
  prerelease: boolean;
  htmlUrl: string;
  downloads: { macArm64?: ReleaseAsset; macX64?: ReleaseAsset; windows?: ReleaseAsset };
  manifestUrl?: string;
}

const UA = { 'user-agent': 'wren-site', accept: 'application/vnd.github+json' };

/** Release notes shipped in the repo (`releases/vX.Y.Z.md`): instant fallback if GitHub is slow or rate-limited. */
export function bundledReleaseNotes(dir?: string): ReleaseNote[] {
  const dirs = dir ? [dir] : [resolve(process.cwd(), '../../releases'), resolve(process.cwd(), 'releases')];
  const found = dirs.find((d) => existsSync(d));
  if (!found) return [];
  const out: ReleaseNote[] = [];
  try {
    for (const file of readdirSync(found)) {
      const m = /^v(\d+\.\d+\.\d+)\.md$/.exec(file);
      if (!m) continue;
      const version = m[1]!;
      const notes = readFileSync(join(found, file), 'utf8').trim();
      if (!notes) continue;
      out.push({
        version,
        name: `Wren ${version}`,
        notes,
        htmlUrl: `https://github.com/${env.releasesRepo}/releases/tag/v${version}`,
      });
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Recent release notes, newest first, merging GitHub Releases with bundled `releases/v*.md` notes. `installed` is the
 * version a computer runs: it is out, even while the saved copy of GitHub's list doesn't have it yet.
 */
export async function recentReleases(limit = 15, opts: { bundledDir?: string; installed?: string | null } = {}): Promise<ReleaseNote[]> {
  const byVersion = new Map<string, ReleaseNote>();
  for (const r of bundledReleaseNotes(opts.bundledDir)) byVersion.set(r.version, r);
  try {
    const res = await fetch(`https://api.github.com/repos/${env.releasesRepo}/releases?per_page=20`, { headers: UA, next: { revalidate: 300 } });
    if (res.ok) {
      const list = (await res.json()) as {
        tag_name: string;
        name?: string;
        body?: string;
        published_at?: string;
        draft?: boolean;
        html_url?: string;
      }[];
      // Notes written ahead of their release (deployed with the site) aren't news until it is out.
      const listed = highestVersion(...list.filter((x) => !x.draft).map((x) => x.tag_name.replace(/^v/, '')));
      const newest = listed && highestVersion(listed, opts.installed);
      if (newest) for (const v of byVersion.keys()) if (compareVersions(v, newest) > 0) byVersion.delete(v);
      for (const x of list) {
        if (x.draft || !/^v?\d+\.\d+\.\d+$/.test(x.tag_name)) continue;
        const version = x.tag_name.replace(/^v/, '');
        const existing = byVersion.get(version);
        const notes = (x.body ?? '').trim() || existing?.notes || '';
        if (!notes) continue;
        byVersion.set(version, {
          version,
          name: (x.name || '').trim() || existing?.name || `Wren ${version}`,
          notes,
          ...(x.published_at ? { publishedAt: x.published_at } : {}),
          htmlUrl: x.html_url || existing?.htmlUrl,
        });
      }
    }
  } catch {
    /* keep bundled notes */
  }
  return [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version)).slice(0, limit);
}

export async function latestRelease(): Promise<Release | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${env.releasesRepo}/releases?per_page=10`, { headers: UA, next: { revalidate: 300 } });
    if (!res.ok) return null;
    const list = (await res.json()) as {
      tag_name: string;
      name: string;
      body: string;
      published_at: string;
      prerelease: boolean;
      draft: boolean;
      html_url: string;
      assets: { name: string; browser_download_url: string; size: number }[];
    }[];
    // Stable channel: plain x.y.z versions only (a semver prerelease such as 0.2.0-beta.1 is never
    // offered), and the highest version wins rather than the most recently published. GitHub's
    // "pre-release" flag isn't used: every 0.x build is published with it.
    const r = list
      .filter((x) => !x.draft && /^v?\d+\.\d+\.\d+$/.test(x.tag_name) && x.assets.some((a) => a.name === 'wren-update.json'))
      .sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0];
    if (!r) return null;
    const find = (re: RegExp) => {
      const a = r.assets.find((x) => re.test(x.name));
      return a ? { name: a.name, url: a.browser_download_url, size: a.size } : undefined;
    };
    return {
      version: r.tag_name.replace(/^v/, ''),
      name: r.name || r.tag_name,
      notes: r.body ?? '',
      publishedAt: r.published_at,
      prerelease: r.prerelease,
      htmlUrl: r.html_url,
      downloads: { macArm64: find(/mac-arm64\.dmg$/), macX64: find(/mac-x64\.dmg$/), windows: find(/win-x64-setup\.exe$/) },
      manifestUrl: r.assets.find((a) => a.name === 'wren-update.json')?.browser_download_url,
    };
  } catch {
    return null;
  }
}

export async function updateManifest(r: Release): Promise<{ version: string; notes: string; platforms: Record<string, UpdateEntry> } | null> {
  if (!r.manifestUrl) return null;
  const res = await fetch(r.manifestUrl, { headers: { 'user-agent': 'wren-site' }, next: { revalidate: 300 } });
  if (!res.ok) return null;
  return res.json();
}

export { compareVersions } from '@wren/core';
