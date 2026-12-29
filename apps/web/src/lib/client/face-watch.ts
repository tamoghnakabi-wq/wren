// Agent characters notice the mouse: near one, its eyes and face turn to the pointer; over one, it gives a little hop
// and says hello. One listener for all of them. It only works while the pointer moves near a face that is on screen,
// writes a few numbers on that face (globals.css, "It notices the mouse", turns them into motion) and stops once the
// face has come to rest. Off for touch and for people who asked for less motion.

/** One number moving to where it's going like a weight on a spring. */
export interface Spring {
  at: number;
  v: number;
}
/** `stiff` how quickly it gets there, `damp` how little it swings on. True while it's still moving. */
export function spring(s: Spring, to: number, dt: number, stiff: number, damp: number): boolean {
  // Small steps, so a slow frame can't fling it.
  for (let left = Math.min(dt, 0.1); left > 0; left -= 0.008) {
    const t = Math.min(left, 0.008);
    s.v += ((to - s.at) * stiff - s.v * damp) * t;
    s.at += s.v * t;
  }
  if (Math.abs(to - s.at) > 0.004 || Math.abs(s.v) > 0.04) return true;
  s.at = to;
  s.v = 0;
  return false;
}

/** How far around a face of this size (px) it notices the pointer. */
export const reach = (size: number) => 90 + size * 1.7;

/** Where a face looks for a pointer `dx`, `dy` px from its middle: -1…1 each way, fading out at the edge of its reach. */
export function gaze(dx: number, dy: number, size: number): [number, number] {
  const far = Math.hypot(dx, dy);
  const r = reach(size);
  if (!(far < r)) return [0, 0];
  const edge = Math.min(1, (r - far) / (r * 0.35));
  // Right over its face it looks straight at you; a little way off it already looks all the way.
  const k = (edge * edge * (3 - 2 * edge)) / (far + size * 0.28);
  return [dx * k, dy * k];
}

interface Face {
  svg: SVGSVGElement;
  /** Its face's middle, as a part of the drawing. */
  mid: [number, number];
  seen: boolean;
  x: Spring;
  y: Spring;
  hop: Spring;
  over: boolean;
  greeted: number;
  bye?: ReturnType<typeof setTimeout>;
}

const faces = new Map<Element, Face>();
let pointer: { x: number; y: number; on: Element | null } | null = null;
let frame = 0;
let last = 0;
let stop: (() => void) | null = null;
let seer: IntersectionObserver | null = null;

const wake = () => {
  if (frame) return;
  last = 0;
  frame = requestAnimationFrame(tick);
};

function greet(f: Face, now: number) {
  if (now - f.greeted < 1100) return;
  f.greeted = now;
  f.svg.dataset.greet = '';
  clearTimeout(f.bye);
  f.bye = setTimeout(() => delete f.svg.dataset.greet, 1100);
  // In a row that was just pointed at it is hopping already.
  if (!f.svg.querySelector('.wc-body')?.getAnimations().some((a) => (a as CSSAnimation).animationName === 'wc-perk')) f.hop.v = -64;
}

function tick(now: number) {
  frame = 0;
  const dt = last ? (now - last) / 1000 : 1 / 60;
  last = now;
  const p = document.hidden ? null : pointer;
  // First every place on the page is read, then everything is written: the page is measured once a frame.
  const places = [...faces.values()].filter((f) => f.seen).map((f) => ({ f, box: p ? f.svg.getBoundingClientRect() : null }));
  let moving = false;
  for (const { f, box } of places) {
    let to: [number, number] = [0, 0];
    let over = false;
    if (p && box?.width) {
      const dx = p.x - (box.left + box.width * f.mid[0]);
      const dy = p.y - (box.top + box.height * f.mid[1]);
      if (Math.hypot(dx, dy) < reach(box.width) && !f.svg.closest('[inert]')) {
        to = gaze(dx, dy, box.width);
        // On the face itself, and nothing lies over it there.
        over = Math.hypot((p.x - box.left) / box.width - 0.5, (p.y - box.top) / box.height - 0.6) < 0.42 && !!p.on && (f.svg.contains(p.on) || p.on.contains(f.svg));
      }
    }
    if (over !== f.over) {
      f.over = over;
      if (over) greet(f, now);
    }
    if (!to[0] && !to[1] && !f.x.at && !f.y.at && !f.hop.at && !f.hop.v && !f.x.v && !f.y.v) continue;
    const a = spring(f.x, to[0], dt, 210, 25);
    const b = spring(f.y, to[1], dt, 210, 25);
    const c = spring(f.hop, 0, dt, 300, 13);
    moving = moving || a || b || c;
    const css = f.svg.style;
    css.setProperty('--wc-x', f.x.at.toFixed(3));
    css.setProperty('--wc-y', f.y.at.toFixed(3));
    css.setProperty('--wc-hop', f.hop.at.toFixed(3));
  }
  if (moving) frame = requestAnimationFrame(tick);
  else last = 0;
}

function listen(): () => void {
  const ok = window.matchMedia('(hover: hover) and (pointer: fine)');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const move = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || !ok.matches || calm.matches) return gone();
    pointer = { x: e.clientX, y: e.clientY, on: e.target instanceof Element ? e.target : null };
    wake();
  };
  const gone = () => {
    if (!pointer) return;
    pointer = null;
    wake();
  };
  // The page moves under a pointer that doesn't: only matters to a face that is looking at it.
  const scroll = () => pointer && [...faces.values()].some((f) => f.x.at || f.y.at) && wake();
  const opts = { passive: true, capture: true } as const;
  window.addEventListener('pointermove', move, opts);
  window.addEventListener('scroll', scroll, opts);
  document.documentElement.addEventListener('pointerleave', gone);
  return () => {
    window.removeEventListener('pointermove', move, opts);
    window.removeEventListener('scroll', scroll, opts);
    document.documentElement.removeEventListener('pointerleave', gone);
    cancelAnimationFrame(frame);
    frame = 0;
    pointer = null;
  };
}

/** Lets this character notice the mouse until the returned function is called. `mid`: its face's middle, 0…1. */
export function watchFace(svg: SVGSVGElement, mid: [number, number]): () => void {
  seer ??= new IntersectionObserver((list) => {
    for (const e of list) {
      const f = faces.get(e.target);
      if (f) f.seen = e.isIntersecting;
    }
  });
  stop ??= listen();
  const f: Face = { svg, mid, seen: false, x: { at: 0, v: 0 }, y: { at: 0, v: 0 }, hop: { at: 0, v: 0 }, over: false, greeted: -9999 };
  faces.set(svg, f);
  seer.observe(svg);
  return () => {
    clearTimeout(f.bye);
    faces.delete(svg);
    seer?.unobserve(svg);
    if (faces.size) return;
    stop?.();
    stop = null;
  };
}
