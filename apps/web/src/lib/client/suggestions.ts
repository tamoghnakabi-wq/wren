// Suggested tasks on Home (as Muse's Ideas): a few things to hand off, chosen by what is set up. A tap fills the
// message box (placeholders in [brackets], the first one selected) and never sends; some open a page instead.

export interface Suggestion {
  id: string;
  label: string;
  /** Fills the message box. */
  text?: string;
  /** Opens a page instead. */
  href?: string;
}

export interface SuggestionContext {
  agentId: string;
  agentName: string;
  /** The agent works on the user's computer (its files, their browser). */
  onComputer: boolean;
  github: boolean;
  /** The agent can read the web. */
  web: boolean;
  /** The agent has memories already. */
  remembers: boolean;
  /** The user has set a goal. */
  hasGoal: boolean;
}

/** At most four, the ones that fit best first. */
export function suggestionsFor(c: SuggestionContext): Suggestion[] {
  const all: (Suggestion | false)[] = [
    !c.remembers && { id: 'memory', label: 'Bring over what ChatGPT or Claude knows about you', href: `/app/agents/${c.agentId}?tab=memory` },
    !c.hasGoal && { id: 'goal', label: 'Set a goal and check in each week', href: '/app/goals?new=1' },
    c.github && { id: 'issues', label: 'Sort out my GitHub issues', text: 'Go through the open issues in [owner/repo] and tell me which to close, which to fix first, and why.' },
    c.onComputer && { id: 'downloads', label: 'Tidy a folder', text: 'Tidy [my Downloads folder]: put files into folders by type, and tell me what you moved.' },
    c.web && { id: 'brief', label: 'Research something for me', text: 'Research [topic] and give me a one-page brief with the key points and sources.' },
    c.web && { id: 'compare', label: 'Compare options side by side', text: 'Compare [option A] and [option B] for [what I need] and show me a table of the differences, then recommend one.' },
    { id: 'tomorrow', label: 'Remind me tomorrow', text: 'Tomorrow at 9am, remind me to [what].' },
    !c.web && !c.onComputer && { id: 'plan', label: 'Plan something with me', text: 'Help me plan [what]: break it into steps and tell me what to do first.' },
  ];
  return all.filter((s): s is Suggestion => !!s).slice(0, 4);
}
