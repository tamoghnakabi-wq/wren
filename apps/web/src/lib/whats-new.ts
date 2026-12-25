import { compareVersions } from '@wren/core/semver';

export interface ReleaseEntry {
  version: string;
  name: string;
  notes: string;
  publishedAt?: string;
  htmlUrl?: string;
}

const PLAIN_SEMVER = /^\d+\.\d+\.\d+$/;

/** Pick the highest valid plain semver string from the given candidates. */
export function highestVersion(...versions: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const raw of versions) {
    const v = raw?.trim();
    if (!v || !PLAIN_SEMVER.test(v)) continue;
    if (!best || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

export interface PartitionResult {
  /** The version this user is currently running (desktop version, or latest release on web). */
  currentVersion: string | null;
  /** Releases to highlight at the top (everything newer than `seenVersion` up to `currentVersion`, or just `currentVersion` when caught up). */
  fresh: ReleaseEntry[];
  /** Previous releases shown under "Earlier updates". */
  earlier: ReleaseEntry[];
  /** True when the dialog should open automatically after an update. */
  shouldAutoOpen: boolean;
  /** True when `fresh` represents releases the user hasn't dismissed yet. */
  hasUnread: boolean;
  /** The newest release whose notes are listed. Older than `currentVersion` while the list is behind: only this one counts as read. */
  shownVersion: string | null;
  /** A newer release available to install on desktop, if the user is on an older build. */
  pendingUpdate: ReleaseEntry | null;
}

/**
 * Split recent release notes into what's new for this user vs earlier updates, and decide
 * whether the "What's new" dialog should auto-open after an update.
 */
export function partitionReleases(opts: {
  releases: ReleaseEntry[];
  installedVersion?: string | null;
  seenVersion?: string | null;
  onboarded?: boolean;
}): PartitionResult {
  const sorted = [...opts.releases]
    .filter((r) => PLAIN_SEMVER.test(r.version) && r.notes.trim().length > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  if (!sorted.length) {
    return { currentVersion: null, fresh: [], earlier: [], shouldAutoOpen: false, hasUnread: false, shownVersion: null, pendingUpdate: null };
  }

  const installed = highestVersion(opts.installedVersion);
  const seen = highestVersion(opts.seenVersion);

  // On desktop, show releases up to the installed version as current; anything newer is a pending update.
  const currentVersion = installed ?? sorted[0]!.version;
  const pendingUpdate = installed ? (sorted.find((r) => compareVersions(r.version, installed) > 0) ?? null) : null;
  const visible = installed ? sorted.filter((r) => compareVersions(r.version, installed) <= 0) : sorted;

  if (!visible.length) {
    return { currentVersion, fresh: [], earlier: [], shouldAutoOpen: false, hasUnread: false, shownVersion: null, pendingUpdate };
  }

  // Versions strictly newer than what the user last dismissed (up to `currentVersion`).
  const unseen = seen ? visible.filter((r) => compareVersions(r.version, seen) > 0) : visible.slice(0, 1);
  const hasUnread = seen ? compareVersions(currentVersion, seen) > 0 && unseen.length > 0 : !!opts.onboarded;

  // Brand-new signups (!onboarded && !seen) stay quiet on first launch; existing users or any version jump auto-open once.
  const shouldAutoOpen = hasUnread;

  const fresh = unseen.length > 0 ? unseen : visible.slice(0, 1);
  const freshSet = new Set(fresh.map((r) => r.version));
  const earlier = visible.filter((r) => !freshSet.has(r.version));

  return { currentVersion, fresh, earlier, shouldAutoOpen, hasUnread, shownVersion: visible[0]!.version, pendingUpdate };
}
