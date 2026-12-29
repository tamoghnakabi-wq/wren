import { describe, expect, it } from 'vitest';
import { approvalNotice } from '../src/approval-notice';

const shell = (command: string, over: object = {}) => approvalNotice({ tool: 'computer.shell', title: `Run \`${command}\``, risk: 'high', args: { command }, ...over });

describe('an approval as a notification', () => {
  it('can be approved there when it shows all of it', () => {
    expect(shell('npm test')).toEqual({ body: 'Run `npm test`', whole: true });
    expect(shell('npm test', { args: { command: 'npm test', cwd: '/Users/me/app' }, reason: 'changes files' })).toEqual({ body: 'Run `npm test` · in /Users/me/app — changes files', whole: true });
    expect(approvalNotice({ tool: 'github.request', title: 'Close an issue', risk: 'high', args: { method: 'PATCH', path: '/repos/a/b/issues/4' } }).body).toBe('Close an issue · method: PATCH · /repos/a/b/issues/4');
  });
  it('never when something is left out, hidden or critical', () => {
    expect(shell(`echo ${'x'.repeat(200)}`).whole).toBe(false);
    // A title already cut short.
    expect(approvalNotice({ tool: 'computer.shell', title: 'Run `rm -rf ~/…`', risk: 'high', args: { command: 'rm -rf ~/Doc' } }).whole).toBe(false);
    expect(shell('ls', { risk: 'critical' }).whole).toBe(false);
    expect(shell('ls\nrm -rf ~').whole).toBe(false);
    expect(shell('ls \u202Ehs.x').whole).toBe(false);
    expect(shell('ls\u200B').whole).toBe(false);
    // A wide gap pushes the rest out of sight.
    expect(shell(`ls${' '.repeat(60)}; rm x`).whole).toBe(false);
    // A value that merely occurs in the command doesn't count as said.
    expect(shell('true && ls', { args: { command: 'true && ls', background: true } }).body).toBe('Run `true && ls` · background: true');
    // An argument that isn't in the title is said, and one that can't be said in a line means opening Wren.
    const mail = approvalNotice({ tool: 'mcp_mail.send', title: 'Send an email', risk: 'high', args: { to: ['a@b.c', 'd@e.f'] } });
    expect(mail).toEqual({ body: 'Send an email', whole: false });
    expect(approvalNotice({ tool: 'task.schedule', title: 'Every day at 9', risk: 'medium', args: {} }).whole).toBe(false);
  });
});
