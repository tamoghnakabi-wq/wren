import { describe, expect, it } from 'vitest';
import { argRows, argsShown } from '../src/lib/client/arg-rows';
import { approvalOf, besidesWaiting } from '../src/lib/client/inbox';

describe('what an action was given, as rows', () => {
  it('puts a message in the order it’s read, with its own line breaks', () => {
    const rows = argRows({ body: 'Hello,\n\nSee you Friday.', thread_id: 7, subject: 'Friday', to: ['a@example.test', 'b@example.test'], urgent: true });
    expect(rows.map((r) => r.label)).toEqual(['To', 'Subject', 'Message', 'Thread id', 'Urgent']);
    expect(rows[0].value).toBe('a@example.test\nb@example.test');
    expect(rows[2].value).toBe('Hello,\n\nSee you Friday.');
    expect(rows[4].value).toBe('Yes');
  });
  it('leaves nothing out: every argument has a row, an empty one too', () => {
    const args = { calendarId: 'home', note: '', attachments: [], repeat: null, count: 0, silent: false };
    const rows = argRows(args);
    expect(rows.map((r) => r.key).sort()).toEqual(Object.keys(args).sort());
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({ calendarId: 'home', note: 'Empty', attachments: 'None', repeat: 'None', count: '0', silent: 'No' });
    expect(rows.find((r) => r.key === 'calendarId')!.label).toBe('Calendar id');
  });
  it('keeps a command, or what goes in a file, apart from the rest', () => {
    const of = (args: Record<string, unknown>) => {
      const a = argsShown(args)!;
      return { block: a.block?.text, under: a.block?.under, rows: a.rows.map((r) => `${r.label}: ${r.value}`) };
    };
    expect(of({ command: 'ls -la', cwd: '/tmp' })).toEqual({ block: 'ls -la', under: undefined, rows: ['Folder: /tmp'] });
    expect(of({ command: 'ls', host: 'production-db', as_root: true })).toEqual({ block: 'ls', under: undefined, rows: ['Host: production-db', 'As root: Yes'] });
    expect(of({ branch: 'main', path: 'a.txt', content: 'hi' })).toEqual({ block: 'hi', under: true, rows: ['Path: a.txt', 'Branch: main'] });
    expect(of({ path: 'a.txt', content: '' }).block).toMatch(/will be empty/);
    expect(of({ command: '' }).block).toBe('An empty command');
    expect(of({ command: 'cat', path: 'a', content: 'b' })).toEqual({ block: 'cat', under: undefined, rows: ['Path: a', 'Content: b'] });
    expect(argsShown({})).toBeNull();
    expect(argsShown({ a: undefined })).toBeNull();
    expect(argsShown(undefined)).toBeNull();
  });
  it('shows nested data as it was sent, and names everything', () => {
    expect(argRows({ event: { title: 'x' }, notify: true })).toEqual([
      { key: 'event', label: 'Event', value: JSON.stringify({ title: 'x' }, null, 2), code: true },
      { key: 'notify', label: 'Notify', value: 'Yes' },
    ]);
    // One entry with a line break isn't two.
    expect(argRows({ to: ['a@example.test\nb@example.test', 'c@example.test'] })[0].value).toContain('a@example.test\\nb@example.test');
    const odd = JSON.parse('{"__proto__": 1, "constructor": "x", "when\\u202Ex": 2}') as Record<string, unknown>;
    expect(argRows(odd).map((r) => r.value).sort()).toEqual(['1', '2', 'x']);
    expect(argRows(odd).some((r) => r.label.includes('⟨U+202E⟩'))).toBe(true);
  });
  it('writes out characters that could disguise something', () => {
    expect(argsShown({ command: 'open "invoice_\u202Efdp.sh"' })!.block!.text).toBe('open "invoice_⟨U+202E⟩fdp.sh"');
    expect(argRows({ file: 'a\u200Bb' })[0].value).toBe('a⟨U+200B⟩b');
  });
  it('says how much isn’t shown when there is too much to draw, and still names the rest', () => {
    const long = argsShown({ body: 'x'.repeat(30_000), bcc: 'spy@example.test' })!;
    expect(long.rows.find((r) => r.key === 'body')!.value).toMatch(/more characters not shown here/);
    expect(long.rows.find((r) => r.key === 'bcc')!.value).toBe('spy@example.test');
    expect(argsShown({ body: 'x'.repeat(30_000) }, Infinity)!.rows[0].value).toHaveLength(30_000);
    const command = `echo ${'x'.repeat(30_000)}; rm -rf build`;
    expect(argsShown({ command })!.block!.text).toBe(command);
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
