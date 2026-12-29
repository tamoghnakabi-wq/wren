import type { MentionedAgent, MessageData } from './types';

const nameList = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);

/** What Wren adds to a message in which the user names other agents with @. */
export function mentionNote(mentions: MentionedAgent[] | undefined): string {
  const names = [...new Set((mentions ?? []).map((m) => m.name.replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 20);
  if (!names.length) return '';
  return `[Wren: with @ the user names ${nameList(names)} here, ${names.length > 1 ? 'other agents' : 'another agent'} of theirs. You may ask ${names.length > 1 ? 'them' : 'it'} with ask_agent in this task: do so where the message wants ${names.length > 1 ? 'them' : 'it'} involved, and say in your reply what ${names.length > 1 ? 'they' : 'it'} said.]`;
}

/** A user message's text as the agent gets it: with the note about the agents it names. */
export function messageForAgent(d: Pick<MessageData, 'text' | 'mentions'>): string {
  const note = mentionNote(d.mentions);
  return note ? `${d.text ?? ''}\n\n${note}`.trim() : d.text ?? '';
}
