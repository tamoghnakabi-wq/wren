import type { Approval, Notification } from './types';

/** The approval a notification is about (its link names it). */
export const approvalOf = (n: Pick<Notification, 'kind' | 'url'>): string | undefined => (n.kind === 'approval' && n.url ? /[?&]approval=([0-9a-f-]{36})/i.exec(n.url)?.[1] : undefined);

/**
 * The notifications apart from those of an approval that's still waiting: its card is in the Inbox already, so both
 * would show and count one thing twice.
 */
export function besidesWaiting<T extends Pick<Notification, 'kind' | 'url'>>(notifications: T[], waiting: Pick<Approval, 'id'>[]): T[] {
  if (!waiting.length) return notifications;
  const ids = new Set(waiting.map((a) => a.id));
  return notifications.filter((n) => !ids.has(approvalOf(n) ?? ''));
}
