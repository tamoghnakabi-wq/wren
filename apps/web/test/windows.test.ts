import { describe, expect, it } from 'vitest';
import { become, change, close, fit, front, MAX_AWAY, MAX_WINDOWS, MIN_H, MIN_W, open, parse, RAIL, smaller, type ChatWindow, type WindowsState } from '../src/lib/client/windows';

const room = { w: 1440, h: 900, top: 0 };
const empty: WindowsState = { list: [], side: 440 };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('floating chat windows', () => {
  it('opens each new window clear of the last, inside the page', () => {
    let s = empty;
    for (let i = 0; i < 4; i++) s = open(s, id(i), 'float', room);
    expect(new Set(s.list.map((w) => `${w.x},${w.y}`)).size).toBe(4);
    for (const w of s.list) {
      expect(w.x).toBeGreaterThanOrEqual(0);
      expect(w.x + w.w).toBeLessThanOrEqual(room.w);
      expect(w.y + w.h).toBeLessThanOrEqual(room.h);
    }
  });
  // A window covers another's name when it's in front of it and lies over its header.
  const covered = (s: WindowsState) => {
    const f = s.list.filter((w) => w.mode === 'float');
    return f.filter((w) => f.some((o) => o.z > w.z && o.x < w.x + w.w && w.x < o.x + o.w && o.y < w.y + 48 && w.y < o.y + o.h)).map((w) => w.id);
  };
  for (const at of [{ w: 1440, h: 900, top: 0, left: 272 }, { w: 1200, h: 800, top: 38, left: 272, foot: 130 }, { w: 1920, h: 1080, top: 0, left: 68, foot: 130 }, { w: 1024, h: 700, top: 0, left: 272 }])
    it(`never opens one over another’s name and buttons (${at.w} px)`, () => {
      let s = empty;
      const most = at.h > 750 ? 4 : 2;
      for (let i = 0; i < most; i++) {
        s = open(s, id(i), 'float', at);
        expect(covered(s), `with ${i + 1}`).toEqual([]);
      }
      for (const w of s.list) expect(w.x).toBeGreaterThanOrEqual(at.left);
    });
  it('puts the second one beside the first while there is room', () => {
    const s = open(open(empty, id(1), 'float', { ...room, left: 272 }), id(2), 'float', { ...room, left: 272 });
    const [a, b] = s.list;
    expect(b.x + b.w).toBeLessThan(a.x);
    expect([b.y, b.h]).toEqual([a.y, a.h]);
  });
  const over = (o: ChatWindow, w: ChatWindow) => o.x < w.x + w.w && w.x < o.x + o.w && o.y < w.y + 48 && w.y < o.y + o.h;
  const hidden = (a: ChatWindow, b: ChatWindow) => a.x >= b.x && a.x + a.w <= b.x + b.w && a.y >= b.y && a.y + a.h <= b.y + b.h;
  it('leaves an edge of every window in sight when an older one comes to the front', () => {
    for (const at of [{ w: 1200, h: 800, top: 0, left: 272 }, { w: 1024, h: 768, top: 0, left: 272 }, { w: 1440, h: 900, top: 0, left: 272 }])
      for (const side of [false, true]) {
        let s = side && at.w >= 1180 ? open(empty, id(9), 'side', at) : empty;
        for (let i = 0; i < 4; i++) s = open(s, id(i), 'float', at);
        const f = s.list.filter((w) => w.mode === 'float');
        for (const a of f) for (const b of f) if (a !== b) expect(hidden(a, b), `${at.w} ${a.id} behind ${b.id}`).toBe(false);
      }
  });
  it('finds a free place however often one is opened and the one before it closed', () => {
    const at = { w: 1200, h: 800, top: 0, left: 272 };
    let s = open(empty, id(0), 'float', at);
    for (let i = 1; i < 30; i++) {
      s = open(s, id(i), 'float', at);
      expect(covered(s), `number ${i}`).toEqual([]);
      s = close(s, id(i - 1));
    }
    // It doesn't get smaller each time either.
    expect(Math.max(...open(close(s, id(29)), id(30), 'float', at).list.map((w) => w.h))).toBe(640);
  });
  it('gives a window its own size back once there is room again', () => {
    const at = { w: 1200, h: 800, top: 0, left: 272 };
    let s = open(empty, id(1), 'float', at);
    s = change(s, id(1), { w: 500, h: 600 }, at);
    s = open(open(s, id(2), 'side', at), id(1), 'float', at);
    expect(s.list.find((w) => w.id === id(1))!.w).toBeLessThan(500);
    s = open(close(s, id(2)), id(3), 'side', { ...at, w: 1900, h: 1000 });
    s = change(s, id(1), { mode: 'side' }, { ...at, w: 1900, h: 1000 });
    s = open(s, id(4), 'side', { ...at, w: 1900, h: 1000 });
    expect(s.list.find((w) => w.id === id(1))).toMatchObject({ w: 500, h: 600 });
  });
  it('makes way when the chat at the side moves for the ones put away, and when the app gets narrower', () => {
    const at = { ...room, left: 272 };
    let s = open(open(open(empty, id(1), 'side', at), id(2), 'float', at), id(3), 'float', at);
    s = change(s, id(3), { mode: 'away' }, at);
    const two = s.list.find((w) => w.id === id(2))!;
    expect(two.x + two.w).toBeLessThanOrEqual(at.w - RAIL - s.side - 8);
    s = smaller(s, { ...at, w: 1220 }, at.w);
    const now = s.list.find((w) => w.id === id(2))!;
    expect(now.x + now.w).toBeLessThanOrEqual(1220 - RAIL - s.side - 8);
    // One put over the chat at the side by hand stays there.
    const by = change(open(open(empty, id(1), 'side', at), id(2), 'float', at), id(2), { x: 900, y: 100 }, at);
    expect(smaller(by, { ...at, w: 1400 }, at.w).list.find((w) => w.id === id(2))!.x).toBe(900);
  });
  // Whatever someone does, in any order. Seeded, so a failure comes back the same.
  for (const at of [{ w: 1024, h: 700, top: 0, left: 272 }, { w: 1200, h: 800, top: 38, left: 272, foot: 130 }, { w: 1440, h: 900, top: 0, left: 272, foot: 130 }, { w: 1920, h: 1080, top: 0, left: 68 }])
    for (const byHand of [false, true])
      it(`keeps every name and button in reach through any mix of steps (${at.w} px${byHand ? ', some moved by hand' : ''})`, () => {
        for (let seed = 1; seed <= 60; seed++) {
          let q = seed * 7919;
          const rnd = (n: number) => ((q = (q * 1103515245 + 12345) % 2147483648), Math.floor((q / 2147483648) * n));
          const log: string[] = [];
          let s = empty;
          let r = at;
          for (let k = 0, n = 0; k < 40; k++) {
            const pick = (l: ChatWindow[]) => l[rnd(l.length)]?.id;
            const f = s.list.filter((w) => w.mode === 'float');
            const away = s.list.filter((w) => w.mode === 'away');
            const op = rnd(byHand ? 12 : 10);
            let opened: string | undefined;
            if (op < 4) s = open(s, (opened = id(++n)), 'float', r);
            else if (op === 4 && s.list.length) s = close(s, pick(s.list));
            else if (op === 5 && r.w >= 1180) s = open(s, rnd(2) || !s.list.length ? id(++n) : pick(s.list), 'side', r);
            else if (op === 6 && f.length) s = change(s, pick(f), { mode: 'away' }, r);
            else if (op === 7 && away.length) s = open(s, (opened = pick(away)), 'float', r);
            else if (op === 10 && f.length) s = change(s, pick(f), { x: rnd(at.w), y: rnd(at.h) }, r);
            else if (op === 11) {
              const was = r.w;
              r = { ...at, w: at.w - rnd(3) * 60 };
              s = smaller(s, r, was);
            }
            else if (f.length) s = front(s, pick(f));
            log.push(`${op}`);
            const why = `seed ${seed}: ${log.join(' ')}`;
            const now = s.list.filter((w) => w.mode === 'float');
            const one = now.find((w) => w.id === opened);
            if (one) expect(now.filter((w) => w !== one && over(one, w)), why).toEqual([]);
            if (one) expect(one.z, why).toBe(Math.max(...now.map((w) => w.z)));
            for (const w of now) expect(w.x >= 12 && w.y >= r.top + 12 && w.x + w.w <= r.w && w.y + w.h <= r.h && w.w >= MIN_W && w.h >= MIN_H, why).toBe(true);
          }
        }
      });
  it('moves the windows over the page’s side out of the way when a chat goes there', () => {
    const at = { ...room, left: 272 };
    let s = open(open(open(empty, id(1), 'float', at), id(2), 'float', at), id(3), 'side', at);
    const edge = room.w - s.side - 8;
    for (const w of s.list.filter((w) => w.mode === 'float')) expect(w.x + w.w).toBeLessThanOrEqual(edge);
    expect(covered(s)).toEqual([]);
    // Another chat at the side: the one there before is beside it, with its name in sight.
    s = open(s, id(4), 'side', at);
    for (const w of s.list.filter((w) => w.mode === 'float')) expect(w.x + w.w).toBeLessThanOrEqual(edge);
    expect(covered(s)).toEqual([]);
    // One that isn't in the way stays where it was put.
    const far = change(open(empty, id(1), 'float', at), id(1), { x: 280, y: 100 }, at);
    expect(open(far, id(2), 'side', at).list.find((w) => w.id === id(1))).toMatchObject({ x: 280, y: 100 });
  });
  it('brings one back where it was, unless another one’s name is there now', () => {
    const at = { ...room, left: 272 };
    let s = change(open(empty, id(1), 'float', at), id(1), { x: 500, y: 150, w: 500 }, at);
    s = change(s, id(1), { mode: 'away' }, at);
    expect(open(s, id(1), 'float', at).list[0]).toMatchObject({ x: 500, y: 150, w: 500 });
    s = change(open(s, id(2), 'float', at), id(2), { x: 520, y: 160 }, at);
    s = open(s, id(1), 'float', at);
    expect(covered(s)).toEqual([]);
    expect(s.list.find((w) => w.id === id(1))!.w).toBe(500);
  });
  it('brings a chat that is already open to the front, where it was', () => {
    let s = open(open(empty, id(1), 'float', room), id(2), 'float', room);
    s = change(s, id(1), { x: 200, y: 100 }, room);
    s = open(s, id(1), 'float', room);
    expect(s.list).toHaveLength(2);
    const one = s.list.find((w) => w.id === id(1))!;
    expect([one.x, one.y]).toEqual([200, 100]);
    expect(one.z).toBeGreaterThan(s.list.find((w) => w.id === id(2))!.z);
  });
  it('keeps one chat at the side: the one there before floats', () => {
    const s = open(open(empty, id(1), 'side', room), id(2), 'side', room);
    expect(s.list.filter((w) => w.mode === 'side').map((w) => w.id)).toEqual([id(2)]);
    expect(s.list.find((w) => w.id === id(1))!.mode).toBe('float');
  });
  it('puts the one touched longest ago away past the most, and closes none', () => {
    let s = open(empty, id(50), 'side', room);
    for (let i = 0; i < MAX_WINDOWS; i++) s = open(s, id(i), 'float', room);
    expect(s.list.filter((w) => w.mode === 'away')).toEqual([]);
    s = front(s, id(0));
    s = open(s, id(99), 'float', room);
    expect(s.list).toHaveLength(MAX_WINDOWS + 2);
    expect(s.list.filter((w) => w.mode === 'away').map((w) => w.id)).toEqual([id(1)]);
    expect(s.list.find((w) => w.id === id(50))!.mode).toBe('side');
  });
  it('closes the one put away longest ago once there are too many of those', () => {
    let s = empty;
    for (let i = 0; i < MAX_AWAY + 1; i++) s = change(open(s, id(i), 'float', room), id(i), { mode: 'away' }, room);
    expect(s.list.map((w) => w.id)).toEqual(Array.from({ length: MAX_AWAY }, (_, i) => id(i + 1)));
    expect(parse(JSON.stringify(s))).toEqual(s);
  });
  it('keeps every window off the strip the chats put away wait on, for as long as there are any', () => {
    let s = open(open(empty, id(1), 'float', room), id(2), 'float', room);
    s = change(s, id(2), { x: 5000 }, room);
    const right = (n: number) => s.list.filter((w) => w.id === id(n)).map((w) => w.x + w.w)[0];
    expect(right(2)).toBeGreaterThan(room.w - RAIL);
    s = change(s, id(1), { mode: 'away' }, room);
    expect(right(2)).toBeLessThanOrEqual(room.w - RAIL);
    s = open(s, id(3), 'float', room);
    expect(right(3)).toBeLessThanOrEqual(room.w - RAIL);
    s = change(s, id(3), { x: 5000, w: 9000 }, room);
    expect(right(3)).toBeLessThanOrEqual(room.w - RAIL);
    s = change(open(s, id(1), 'float', room), id(3), { x: 5000 }, room);
    expect(right(3)).toBeGreaterThan(room.w - RAIL);
  });
  it('opens above the page’s own message box, in the first place that’s free', () => {
    const over = { ...room, foot: 130 };
    let s = open(open(empty, id(1), 'float', over), id(2), 'float', over);
    for (const w of s.list) expect(w.y + w.h).toBeLessThanOrEqual(room.h - 130);
    const first = s.list[0];
    s = open(close(s, id(1)), id(3), 'float', over);
    const third = s.list.find((w) => w.id === id(3))!;
    expect([third.x, third.y]).toEqual([first.x, first.y]);
  });
  it('never leaves the header out of reach, or under the desktop window buttons', () => {
    const w = open(empty, id(1), 'float', room).list[0];
    const far = fit({ ...w, x: 5000, y: -400 }, { ...room, top: 38 });
    expect(far.x + far.w).toBeLessThanOrEqual(room.w);
    expect(far.y).toBeGreaterThan(38);
    const tiny = fit({ ...w, w: 10, h: 10 }, room);
    expect([tiny.w, tiny.h]).toEqual([MIN_W, MIN_H]);
    const big = fit({ ...w, w: 9000, h: 9000 }, room);
    expect(big.w).toBeLessThan(room.w);
    expect(big.h).toBeLessThan(room.h);
  });
  it('turns the new-task window into its task, once', () => {
    let s = open(open(empty, id(1), 'float', room), 'new', 'float', room);
    s = become(s, 'new', id(1));
    expect(s.list.map((w) => w.id)).toEqual([id(1)]);
  });
  it('changes nothing for a window that is not there', () => {
    const s = open(empty, id(1), 'float', room);
    expect(close(s, id(2))).toBe(s);
    expect(change(s, id(2), { x: 1 })).toBe(s);
    expect(front(s, id(1))).toBe(s);
  });
  it('reads back only an arrangement that makes sense', () => {
    const s = open(open(empty, id(1), 'side', room), id(2), 'float', room);
    expect(parse(JSON.stringify(s))).toEqual(s);
    expect(parse(null).list).toEqual([]);
    expect(parse('{"list":[{"id":"../x","mode":"float","x":0,"y":0,"w":400,"h":400,"z":1}],"side":"wide"}')).toEqual({ list: [], side: 440 });
    const twice = { ...s, list: [s.list[0], s.list[0], { ...s.list[1], mode: 'side' as const }] };
    expect(parse(JSON.stringify(twice)).list).toHaveLength(1);
  });
});
