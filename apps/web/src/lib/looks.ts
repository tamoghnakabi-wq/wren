// Wren's themes. Each is one hue the whole app is made of (its ground, glass, lines and text) and an ink for what you
// press, in a light and a dark version: Settings' System, Light and Dark choose between those. The colours come from
// these few numbers in app/looks.css, on the same steps of lightness for every theme, so text is as readable in one as
// in the next (test/looks.test.ts reads both files). Status colours, the amber lamp and the agents' own are the same in
// all. Graphite is Wren's own look and has no numbers: it's what globals.css says. Saved per browser, as light and dark
// are. No imports: it's read by the script that runs before the first paint.

export const LOOK_KEY = 'wren-look';

export const LOOKS = [
  { id: 'graphite', name: 'Graphite', words: 'black white grey gray default' },
  { id: 'midnight', name: 'Midnight', words: 'navy blue ink' },
  { id: 'evergreen', name: 'Evergreen', words: 'green forest brass gold' },
  { id: 'aubergine', name: 'Aubergine', words: 'purple plum violet pink' },
  { id: 'rosewood', name: 'Rosewood', words: 'red wine burgundy rose' },
  { id: 'espresso', name: 'Espresso', words: 'brown coffee warm cream' },
] as const;

export type Look = (typeof LOOKS)[number]['id'];

/** The themes with colours of their own: what may be in `data-look`. */
export const TINTED: string[] = LOOKS.map((l) => l.id).filter((id) => id !== 'graphite');

/** The theme a saved word stands for. Anything unknown is Graphite: `data-look` with no colours would leave none. */
export function lookFrom(saved: string | null | undefined): Look {
  return LOOKS.find((l) => l.id === saved)?.id ?? 'graphite';
}

/** Each theme's hue and how much of it there is, as in looks.css, for what is drawn outside the app's own page. */
export const TINTS: Record<Exclude<Look, 'graphite'>, Record<'light' | 'dark', { h: number; c: number; ink: string }>> = {
  midnight: { light: { h: 262, c: 0.0135, ink: 'oklch(0.36 0.13 270)' }, dark: { h: 268, c: 0.034, ink: 'oklch(0.86 0.065 275)' } },
  evergreen: { light: { h: 145, c: 0.0105, ink: 'oklch(0.37 0.07 163)' }, dark: { h: 165, c: 0.024, ink: 'oklch(0.86 0.08 95)' } },
  aubergine: { light: { h: 318, c: 0.0105, ink: 'oklch(0.38 0.12 330)' }, dark: { h: 325, c: 0.03, ink: 'oklch(0.86 0.07 332)' } },
  rosewood: { light: { h: 28, c: 0.0105, ink: 'oklch(0.39 0.12 18)' }, dark: { h: 18, c: 0.028, ink: 'oklch(0.87 0.055 38)' } },
  espresso: { light: { h: 78, c: 0.0125, ink: 'oklch(0.36 0.05 55)' }, dark: { h: 65, c: 0.016, ink: 'oklch(0.9 0.045 82)' } },
};
