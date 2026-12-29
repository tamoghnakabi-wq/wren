import { describe, expect, it } from 'vitest';
import { insertMention, mentionChoices, mentionsIn, namedAgents, typedMention } from '../src/lib/mentions';

const agents = [
  { id: '1', name: 'Scout' },
  { id: '2', name: 'Code' },
  { id: '3', name: 'Code Builder' },
  { id: '4', name: 'Zoë' },
  { id: '5', name: 'scout ' },
];
const names = (t: string) => mentionsIn(t, agents).map((m) => t.slice(m.start, m.end));

describe('naming agents with @', () => {
  it('finds whole names in any case, the longest first', () => {
    expect(names('@Scout, ask @code builder and @Code.')).toEqual(['@Scout', '@code builder', '@Code']);
    expect(names('(@Zoë) @ZOË!')).toEqual(['@Zoë', '@ZOË']);
    expect(names('@Scouts @Codex @ Scout @')).toEqual([]);
  });
  it('leaves emails, paths and packages alone', () => {
    expect(names('me@scout.com npm i @x/@code a/@scout @@scout x.@code')).toEqual([]);
  });
  it('names each agent once, and all that share the name', () => {
    expect(namedAgents('@Scout @scout @Code', agents).map((a) => a.id)).toEqual(['1', '5', '2']);
  });
  it('knows what is being typed after an @', () => {
    expect(typedMention('Ask @Sc', 7)).toEqual({ start: 4, query: 'Sc' });
    expect(typedMention('Ask @', 5)).toEqual({ start: 4, query: '' });
    expect(typedMention('Ask @Code Bu please', 12)).toEqual({ start: 4, query: 'Code Bu' });
    expect(typedMention('me@sc', 5)).toBeNull();
    expect(typedMention('Ask @\nhm', 8)).toBeNull();
    expect(typedMention('Ask @ now', 9)).toBeNull();
    expect(typedMention('none', 4)).toBeNull();
  });
  it('offers names that start with it, then names with such a word', () => {
    expect(mentionChoices('b', agents).map((a) => a.id)).toEqual(['3']);
    expect(mentionChoices('CO', agents).map((a) => a.id)).toEqual(['2', '3']);
    expect(mentionChoices('', agents)).toHaveLength(5);
    expect(mentionChoices('nothing', agents)).toEqual([]);
  });
  it('stops offering once the name is there in full, unless a longer one goes on from it', () => {
    expect(mentionChoices('zoë', agents)).toEqual([]);
    expect(mentionChoices('Zoë ', agents)).toEqual([]);
    expect(mentionChoices('Zoë please', agents)).toEqual([]);
    expect(mentionChoices('Code', agents).map((a) => a.id)).toEqual(['2', '3']);
    expect(mentionChoices('Code ', agents).map((a) => a.id)).toEqual(['3']);
    expect(mentionChoices('Code please', agents)).toEqual([]);
  });
  it('puts the chosen name in, with a space to carry on', () => {
    expect(insertMention('Ask @Sc', 4, 7, 'Scout')).toEqual({ text: 'Ask @Scout ', caret: 11 });
    expect(insertMention('Ask @Sc about it', 4, 7, 'Scout')).toEqual({ text: 'Ask @Scout about it', caret: 11 });
    expect(insertMention('Ask @Sc, then', 4, 7, 'Scout')).toEqual({ text: 'Ask @Scout, then', caret: 10 });
  });
});
