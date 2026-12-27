'use client';

// The left bar glides open and closed. Its two layouts are plain CSS (`rail:`), so it's laid out once in the new one
// and moved from where everything was: the bar's edge by its width (the page follows it), every icon from its old place
// to its new one, and the words fade. What was there before a close is a copy that stays under the page's edge while
// it goes, because the bar itself is a rail by then.
// `data-glide` marks what is there in both layouts; its icon (`data-glide-mark`, or the first one showing) is what's
// followed.

const MS = 440;
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

/** The one under way: how much of the words can be seen, and its end. */
let running: { lit: () => number; stop: () => void } | null = null;

const shows = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const mark = (el: Element) => [...el.querySelectorAll('[data-glide-mark], svg')].find(shows) ?? null;
const marks = (bar: Element) => {
  const at = new Map<Element, DOMRect>();
  for (const el of bar.querySelectorAll('[data-glide]')) {
    const m = mark(el);
    if (m) at.set(el, m.getBoundingClientRect());
  }
  return at;
};

/** What fades: everything that isn't an icon being followed, in as few pieces as possible. */
function words(from: Element, out: Element[] = []): Element[] {
  for (const el of from.children) {
    if (!shows(el)) continue;
    if (el.matches('[data-glide]')) {
      const m = mark(el);
      const within = (x: Element) => {
        for (const c of x.children) {
          if (c === m || !shows(c)) continue;
          if (m && c.contains(m)) within(c);
          else out.push(c);
        }
      };
      within(el);
    } else if (el.querySelector('[data-glide]')) words(el, out);
    else out.push(el);
  }
  return out;
}

/** The bar as it is, for the way out. Its pictures get names of their own: a shape can't be filled from one that's hidden. */
function copyOf(bar: Element): HTMLElement {
  const t = document.createElement('template');
  t.innerHTML = bar.outerHTML.replace(/( id="|url\((?:&quot;|["'])?#|href="#)/g, '$1gone-');
  return t.content.firstElementChild as HTMLElement;
}

/** `flip` puts the bar in its other layout. */
export function glideSidebar(flip: () => void) {
  const bar = document.querySelector<HTMLElement>('.wren-sidebar');
  const inner = bar?.firstElementChild as HTMLElement | null | undefined;
  if (!bar || !inner || !shows(bar) || matchMedia('(prefers-reduced-motion: reduce)').matches) return flip();

  // From where things are now, also halfway through the last one.
  const width = bar.getBoundingClientRect().width;
  const was = marks(bar);
  const copy = copyOf(bar);
  const scrolled = bar.querySelector('.scroll-fade')?.scrollTop ?? 0;
  const lit = running?.lit();
  running?.stop();
  flip();
  const to = bar.offsetWidth;
  if (Math.abs(to - width) < 1) return;
  const opens = to > width;

  const moves: Animation[] = [];
  const move = (el: Element, frames: Keyframe[], o: KeyframeAnimationOptions = {}) => moves.push(el.animate(frames, { duration: MS, easing: EASE, fill: 'backwards', ...o }));

  const is = marks(bar);
  inner.style.width = `${to}px`;
  bar.dataset.gliding = opens ? 'open' : 'closed';
  move(bar, [{ width: `${width}px` }, { width: `${to}px` }]);
  for (const [el, now] of is) {
    const old = was.get(el);
    if (!old) move(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 120, easing: 'ease-out' });
    else move(el, [{ transform: `translate(${old.x + old.width / 2 - now.x - now.width / 2}px, ${old.y + old.height / 2 - now.y - now.height / 2}px)` }, { transform: 'none' }]);
  }
  const labels = words(inner);
  const start = (opens && lit) || 0;
  for (const el of labels) move(el, [{ opacity: start }, { opacity: 1 }], { duration: 260, delay: start ? 0 : 90, easing: 'ease-out' });
  if (!opens) {
    // The wide rows' own backgrounds go as the small ones come.
    for (const el of is.keys()) move(el, [{ backgroundColor: 'transparent', boxShadow: 'none' }, {}], { duration: 200, easing: 'ease-out' });
    copy.classList.remove('wren-sidebar');
    copy.inert = true;
    copy.setAttribute('aria-hidden', 'true');
    Object.assign(copy.style, { position: 'absolute', inset: '0 auto 0 0', width: `${width}px`, zIndex: '0' });
    bar.after(copy);
    copy.querySelector('.scroll-fade')?.scrollTo(0, scrolled);
    for (const el of copy.querySelectorAll<HTMLElement>('[data-glide]')) mark(el)?.setAttribute('style', 'visibility: hidden');
    move(copy, [{ opacity: lit ?? 1 }, { opacity: 0 }], { duration: 200, easing: 'ease-out', fill: 'both' });
  }

  const seen = opens ? labels[0] : copy;
  const stop = () => {
    if (running?.stop !== stop) return;
    running = null;
    for (const m of moves) m.cancel();
    copy.remove();
    inner.style.width = '';
    delete bar.dataset.gliding;
  };
  running = { lit: () => (seen ? Number(getComputedStyle(seen).opacity) : 1), stop };
  void Promise.all(moves.map((m) => m.finished)).then(stop, () => {});
}
