import { describe, expect, it } from 'vitest';
import { become, change, close, fit, front, MAX_AWAY, MAX_WINDOWS, MIN_H, MIN_W, open, parse, RAIL, type WindowsState } from '../src/lib/client/windows';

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
