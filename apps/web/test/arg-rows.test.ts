import { describe, expect, it } from 'vitest';
import { argRows, argsShown } from '../src/lib/client/arg-rows';
import { approvalOf, besidesWaiting } from '../src/lib/client/inbox';

describe('what an action was given, as rows', () => {
  it('puts a message in the order it’s read, with its own line breaks', () => {
    const rows = argRows({ body: 'Hello,\n\nSee you Friday.', thread_id: 7, subject: 'Friday', to: ['a@example.test', 'b@example.test'], urgent: true })!;
    expect(rows.map((r) => r.label)).toEqual(['To', 'Subject', 'Message', 'Thread id', 'Urgent']);
    expect(rows[0].value).toBe('a@example.test\nb@example.test');
    expect(rows[2].value).toBe('Hello,\n\nSee you Friday.');
    expect(rows[4].value).toBe('Yes');
  });
  it('leaves nothing out: every argument has a row, an empty one too', () => {
    const args = { calendarId: 'home', note: '', attachments: [], repeat: null, count: 0, silent: false };
    const rows = argRows(args)!;
    expect(rows.map((r) => r.key).sort()).toEqual(Object.keys(args).sort());
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({ calendarId: 'home', note: 'Empty', attachments: 'None', repeat: 'None', count: '0', silent: 'No' });
    expect(rows.find((r) => r.key === 'calendarId')!.label).toBe('Calendar id');
  });
  it('shows a command, a file’s content and nested data as they were sent', () => {
    expect(argsShown({ command: 'ls -la', cwd: '/tmp' })).toEqual({ text: 'ls -la\n\n[in /tmp]' });
    expect(argsShown({ path: 'a.txt', content: 'hi' })).toEqual({ text: 'a.txt\n\nhi' });
    expect(argsShown({ command: 'ls', host: 'production-db' })).toEqual({ text: 'ls\n\n[host: "production-db"]' });
    expect(argsShown({ event: { title: 'x' } })).toEqual({ text: JSON.stringify({ event: { title: 'x' } }, null, 2) });
    expect(argsShown({ to: [{ email: 'a@example.test' }] })).toHaveProperty('text');
    expect(argsShown({})).toBeNull();
    expect(argsShown(undefined)).toBeNull();
  });
  it('says how much isn’t shown when there is too much to draw', () => {
    const long = argsShown({ body: 'x'.repeat(30_000) }) as { text: string };
    expect(long.text).toMatch(/more characters not shown here/);
    expect(argsShown({ body: 'x'.repeat(30_000) }, Infinity)).toHaveProperty('rows');
  });
});

describe('the Inbox count', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const asks = { kind: 'approval', url: `/app/s/x?approval=${id}` };
  const done = { kind: 'run_completed', url: '/app/s/x' };
  it('counts a waiting approval once: its card, not its notification too', () => {
    expect(approvalOf(asks)).toBe(id);
    expect(besidesWaiting([asks, done], [{ id }])).toEqual([done]);
  });
  it('keeps the notification once the approval no longer waits', () => {
    expect(besidesWaiting([asks, done], [])).toEqual([asks, done]);
    expect(besidesWaiting([asks, { ...asks, url: null }], [{ id: 'other' }])).toHaveLength(2);
  });
});
