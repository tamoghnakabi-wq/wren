import { describe, expect, it } from 'vitest';
import { gaze, reach, spring } from '../src/lib/client/face-watch';

describe('agent faces notice the mouse', () => {
  it('look towards it, straight ahead when it is right over them', () => {
    expect(gaze(0, 0, 92)).toEqual([0, 0]);
    const [rx, ry] = gaze(60, 0, 92);
    expect(rx).toBeGreaterThan(0.6);
    expect(ry).toBe(0);
    const [lx, ly] = gaze(-50, -50, 92);
    expect(lx).toBeLessThan(-0.4);
    expect(ly).toBeCloseTo(lx);
  });

  it('never look further than all the way, and let go smoothly at the edge of their reach', () => {
    for (const size of [16, 28, 92, 200]) {
      let before = gaze(reach(size) * 0.65, 0, size)[0];
      for (let d = reach(size) * 0.66; d <= reach(size) + 5; d += 1) {
        const [x] = gaze(d, 0, size);
        expect(x).toBeLessThanOrEqual(Math.min(1, before + 0.02));
        expect(before - x).toBeLessThan(0.08);
        before = x;
      }
      expect(before).toBe(0);
      expect(gaze(reach(size) * 3, 40, size)).toEqual([0, 0]);
    }
  });

  it('get there in about a third of a second and then rest, also after a slow frame', () => {
    const s = { at: 0, v: 0 };
    let t = 0;
    while (spring(s, 1, 1 / 60, 210, 25)) {
      t += 1 / 60;
      expect(s.at).toBeLessThan(1.02);
      if (t > 2) throw new Error('never rests');
    }
    expect(s).toEqual({ at: 1, v: 0 });
    expect(t).toBeLessThan(0.8);
    const slow = { at: 0, v: 0 };
    spring(slow, 1, 30, 210, 25);
    expect(slow.at).toBeGreaterThan(0.4);
    expect(slow.at).toBeLessThan(1.02);
  });

  it('hop off the ground and come down again', () => {
    const hop = { at: 0, v: -64 };
    let top = 0;
    let n = 0;
    while (spring(hop, 0, 1 / 60, 300, 13) && n++ < 200) top = Math.min(top, hop.at);
    expect(top).toBeLessThan(-1.8);
    expect(top).toBeGreaterThan(-4);
    expect(n).toBeLessThan(90);
  });
});
