import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOOKS, lookFrom, TINTED, TINTS } from '../src/lib/looks';
import { pageTokens } from '../src/lib/pages';

// The themes' colours are made in looks.css from a hue, an amount of it and an ink. This works them out as a browser
// does and holds each pair Wren writes text in to 4.5:1, in every theme, light and dark, and in a floating window.

const css = readFileSync(new URL('../src/app/looks.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const base = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
type Vars = Record<string, string>;

function block(source: string, selector: string): Vars {
  const at = source.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no block for ${selector}`);
  const body = source.slice(source.indexOf('{', at) + 1, source.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const SAMPLE = "[data-sample]:not([data-sample='graphite'])";
const nth = (selector: string, n: number) => {
  let from = 0;
  for (let i = 0; i < n; i++) from = css.indexOf(`\n${selector} {`, from) + 1;
  return block(css.slice(from), selector);
};

function tokens(look: string, mode: 'light' | 'dark', where: 'page' | 'app' | 'window'): Vars {
  const status = mode === 'dark' ? block(base, ".dark [data-sample='graphite']") : block(base, "[data-sample='graphite']");
  const own = mode === 'dark' ? { ...block(css, `\n[data-sample='${look}']`), ...block(css, `.dark [data-sample='${look}']`) } : block(css, `\n[data-sample='${look}']`);
  const v = { ...status, ...own, ...nth(mode === 'dark' ? `.dark ${SAMPLE}` : SAMPLE, 1) };
  if (where !== 'page') Object.assign(v, nth(mode === 'dark' ? `.dark ${SAMPLE}` : SAMPLE, 2));
  if (where === 'window' && mode === 'dark') Object.assign(v, block(css, ':root.dark[data-look] :is(.chat-window, .settings-window)'));
  return v;
}

/** A colour's red, green and blue in light, and whether a screen can show it as it is. */
function rgb(value: string, v: Vars): { c: number[]; fits: boolean } {
  let x = value;
  for (let i = 0; i < 6 && x.includes('var('); i++) x = x.replace(/var\(--([\w-]+)\)/g, (_, n: string) => v[n] ?? `missing-${n}`);
  x = x.replace(/calc\(([\d.]+) \* ([\d.]+)\)/g, (_, a: string, b: string) => String(Number(a) * Number(b)));
  const hex = /^#([0-9a-f]{6})$/i.exec(x);
  if (hex) return { c: [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16) / 255).map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)), fits: true };
  const m = /^oklch\(([\d.]+) ([\d.e-]+) ([\d.]+)\)$/.exec(x);
  if (!m) throw new Error(`can't read ${value} (${x})`);
  const [L, C, H] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const [a, b] = [C * Math.cos(H), C * Math.sin(H)];
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const k = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const c = [4.0767416621 * l - 3.3077115913 * k + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * k - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * k + 1.707614701 * s];
  return { c: c.map((n) => Math.min(1, Math.max(0, n))), fits: c.every((n) => n > -0.002 && n < 1.002) };
}
const luminance = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
function contrast(a: string, b: string, v: Vars) {
  const [x, y] = [luminance(rgb(v[a]!, v).c), luminance(rgb(v[b]!, v).c)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

describe('the themes', () => {
  it('have a name each, and colours in looks.css for all but Graphite', () => {
    expect(new Set(LOOKS.map((l) => l.name)).size).toBe(LOOKS.length);
    expect([...css.matchAll(/^:root\[data-look='(\w+)'\]/gm)].map((m) => m[1])).toEqual(TINTED);
    expect(Object.keys(TINTS)).toEqual(TINTED);
  });

  it('fall back to Graphite for a word that is none of them', () => {
    expect([lookFrom('midnight'), lookFrom('graphite'), lookFrom('nope'), lookFrom(''), lookFrom(null)]).toEqual(['midnight', 'graphite', 'graphite', 'graphite', 'graphite']);
  });

  for (const look of TINTED)
    for (const mode of ['light', 'dark'] as const) {
      it(`${look}, ${mode}: text can be read everywhere, and a screen can show every colour`, () => {
        const low: string[] = [];
        for (const where of ['page', 'app', 'window'] as const) {
          const v = tokens(look, mode, where);
          const grounds = ['bg', 'bg-subtle', 'surface', 'surface-2'];
          const pairs = [
            ...['text', 'text-muted', 'text-faint'].flatMap((t) => grounds.map((g) => [t, g])),
            ...['success', 'warning', 'danger', 'brand-ink'].flatMap((t) => ['bg', 'surface', 'surface-2'].map((g) => [t, g])),
            ['brand-fg', 'brand-solid'],
            ['primary-fg', 'primary'],
            ['brand-ink', 'brand-soft'],
            ['info', 'info-soft'],
            ...(where === 'page' ? [] : [['text', 'bubble'], ['text-muted', 'bubble'], ['text-muted', 'desk-solid'], ['text', 'desk-solid']]),
          ] as [string, string][];
          for (const [a, b] of pairs) {
            const r = contrast(a, b, v);
            if (r < 4.5) low.push(`${where}: ${a} on ${b} ${r.toFixed(2)}`);
          }
          for (const [n, value] of Object.entries(v)) if (/^(var|oklch)\([^/]*\)$/.test(value) && !rgb(value, v).fits) low.push(`${where}: ${n} is outside what a screen shows`);
        }
        expect(low).toEqual([]);
      });

      it(`${look}, ${mode}: a page an agent made has the same colours as the card it is on`, () => {
        const v = tokens(look, mode, 'app');
        const page = pageTokens(mode, look as never);
        for (const [mine, theirs] of [['bg', 'surface'], ['surface', 'surface-2'], ['text', 'text'], ['muted', 'text-muted'], ['border', 'border'], ['accent', 'ink']] as const) {
          const [a, b] = [rgb(page[mine]!, v).c, rgb(v[theirs]!, v).c];
          a.forEach((n, i) => expect(n, `${mine} is not ${theirs}`).toBeCloseTo(b[i]!, 2));
        }
      });
    }
});
