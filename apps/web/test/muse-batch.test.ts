import { describe, expect, it } from 'vitest';
import { checkInText, goalStartText, nextCheckIn } from '../src/lib/goals';
import { IMPORT_MAX, splitMemories } from '../src/lib/client/memory-import';
import { suggestionsFor } from '../src/lib/client/suggestions';

describe('bringing memories over from another AI', () => {
  it('splits the answer into one memory per line, without bullets, headings or repeats', () => {
    const answer = `Here's what I know about you:

## Work
- You're a software engineering student at RMIT.
* You build an agent platform called Wren.
1. You prefer short, plain answers.
2) You prefer short, plain answers.
**Tools:** VS Code and Claude Code.

• You live in Melbourne.`;
    // "Here's what I know about you:" and "## Work" are headings, not facts; the two numbered lines are the same.
    expect(splitMemories(answer).map((m) => m.text)).toEqual([
      "You're a software engineering student at RMIT.",
      'You build an agent platform called Wren.',
      'You prefer short, plain answers.',
      'Tools: VS Code and Claude Code.',
      'You live in Melbourne.',
    ]);
  });

  it('leaves lines that look like secrets unticked, and keeps at most 40', () => {
    const found = splitMemories('- My API key is sk-abc123\n- Password: hunter2\n- I like tea');
    expect(found.map((f) => f.keep)).toEqual([false, false, true]);
    expect(splitMemories(Array.from({ length: 60 }, (_, i) => `- Fact number ${i}`).join('\n'))).toHaveLength(IMPORT_MAX);
    expect(splitMemories(`- ${'x'.repeat(900)}`)[0].text).toHaveLength(600);
  });
});

describe('suggested tasks', () => {
  const base = { agentId: 'a1', agentName: 'Scout', onComputer: false, github: false, web: true, remembers: true, hasGoal: true };
  it('fits them to what is set up, at most four', () => {
    expect(suggestionsFor(base).map((s) => s.id)).toEqual(['brief', 'compare', 'tomorrow']);
    expect(suggestionsFor({ ...base, remembers: false, hasGoal: false, github: true, onComputer: true }).map((s) => s.id)).toEqual(['memory', 'goal', 'issues', 'downloads']);
    expect(suggestionsFor({ ...base, web: false }).map((s) => s.id)).toEqual(['tomorrow', 'plan']);
    expect(suggestionsFor({ ...base, remembers: false })[0]).toEqual({ id: 'memory', label: 'Bring over what ChatGPT or Claude knows about you', href: '/app/agents/a1?tab=memory' });
  });
});

describe('goals', () => {
  it('checks in a day or a week later, or never', () => {
    const from = new Date('2026-11-27T09:00:00Z');
    expect(nextCheckIn('daily', from)?.toISOString()).toBe('2026-11-28T09:00:00.000Z');
    expect(nextCheckIn('weekly', from)?.toISOString()).toBe('2026-12-04T09:00:00.000Z');
    expect(nextCheckIn('none', from)).toBeNull();
  });

  it('starts and checks in with the user’s own words', () => {
    expect(goalStartText('Run a 10k', '')).toBe('My goal: Run a 10k\n\nHelp me get there: break it into a short list of concrete steps, then start on the first.');
    expect(goalStartText('Run a 10k', ' By March ')).toContain('My goal: Run a 10k\n\nBy March\n\n');
    expect(checkInText('Run a 10k')).toContain('Check-in on my goal "Run a 10k"');
  });
});
