'use client';

import { useEffect } from 'react';

/** What moves in steps for as long as something runs (globals.css), and how many beats one of its steps lasts. */
const STEPPED: Record<string, number> = { spin: 1, 'wren-shimmer': 1, 'wren-pulse': 2, 'wc-bob': 2, 'wc-type-l': 2, 'wc-type-r': 2 };
const BEAT_MS = 80;

/**
 * Moves them all from one timer. A CSS animation wakes the page for every frame of the screen, 60 to 120 times a second,
 * even when it only changes ten times a second (steps()); these are paused and set to their next step when there is one,
 * together, so ten things moving cost about what one does. Without this they still run, by CSS alone.
 */
export function useOneClock() {
  useEffect(() => {
    const moving = new Set<CSSAnimation>();
    let timer: ReturnType<typeof setInterval> | undefined;
    let beat = 0;
    const tick = () => {
      if (document.hidden) return;
      beat++;
      // Under Settings' glass nothing moves: every step there would blur the whole app anew.
      const under = document.querySelector('.wren-under[inert]');
      for (const a of moving) {
        // Its element is gone, or its class says something else now.
        if (a.playState === 'idle') moving.delete(a);
        else if (beat % STEPPED[a.animationName] === 0 && !under?.contains((a.effect as KeyframeEffect).target)) a.currentTime = beat * BEAT_MS;
      }
      if (!moving.size) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const take = (a: Animation) => {
      if (!(a instanceof CSSAnimation) || !(a.animationName in STEPPED) || moving.has(a)) return;
      a.pause();
      moving.add(a);
      timer ??= setInterval(tick, BEAT_MS);
    };
    const started = (e: AnimationEvent) => {
      if (e.animationName in STEPPED && e.target instanceof Element) e.target.getAnimations({ subtree: !!e.pseudoElement }).forEach(take);
    };
    document.addEventListener('animationstart', started);
    document.getAnimations().forEach(take);
    return () => {
      document.removeEventListener('animationstart', started);
      clearInterval(timer);
      for (const a of moving) if (a.playState === 'paused') a.play();
    };
  }, []);
}
