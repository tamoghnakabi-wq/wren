import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clampWindowBounds, loadWindowState, parseDeepLink, safeAppPath, saveWindowState, windowBackground } from '../src/main/desktop-ux';

describe('desktop window bounds & theme state', () => {
  it('keeps saved bounds when visible on a connected display and resets when off-screen', () => {
    const displays = [{ x: 0, y: 0, width: 1440, height: 900 }];
    expect(clampWindowBounds({ x: 100, y: 80, width: 1100, height: 720 }, displays)).toEqual({ x: 100, y: 80, width: 1100, height: 720 });
    expect(clampWindowBounds({ x: 3000, y: 200, width: 1100, height: 720, maximized: true }, displays)).toEqual({ width: 1100, height: 720, maximized: true });
    expect(clampWindowBounds({ x: 100, y: 80, width: 200, height: 200 }, displays)).toEqual({ x: 100, y: 80, width: 380, height: 560 });
  });

  it('persists and merges window-state.json cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wren-winstate-'));
    try {
      expect(loadWindowState(dir)).toEqual({});
      saveWindowState(dir, { theme: 'light' });
      saveWindowState(dir, { bounds: { x: 10, y: 20, width: 900, height: 700 } });
      expect(loadWindowState(dir)).toEqual({ theme: 'light', bounds: { x: 10, y: 20, width: 900, height: 700 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('picks matching background colour for theme and OS mode', () => {
    expect(windowBackground('dark', false, 'win32')).toBe('#000000');
    expect(windowBackground('light', true, 'win32')).toBe('#f4f4f3');
    expect(windowBackground('system', true, 'win32')).toBe('#000000');
    expect(windowBackground('system', false, 'win32')).toBe('#f4f4f3');
  });

  it('leaves the window see-through on macOS, where it is glass', () => {
    expect(windowBackground('dark', false, 'darwin')).toBe('#00000000');
    expect(windowBackground('light', true, 'darwin')).toBe('#00000000');
  });
});

describe('deep links and safe app paths', () => {
  it('parses valid wren:// deep links into /app routes and rejects traversal or non-wren URLs', () => {
    expect(parseDeepLink('wren://new')).toBe('/app?compose=1');
    expect(parseDeepLink('wren://whats-new')).toBe('/app?whats-new=1');
    expect(parseDeepLink('wren://settings')).toBe('/app/settings');
    expect(parseDeepLink('wren://s/12345?at=9')).toBe('/app/s/12345?at=9');
    expect(parseDeepLink('wren://app/inbox')).toBe('/app/inbox');
    expect(parseDeepLink('https://evil.example/app')).toBeNull();
    expect(parseDeepLink('wren://app/../../etc/passwd')).toBeNull();
    expect(parseDeepLink('wren://user@evil.example/app')).toBeNull();
    // Encoded dots are resolved before the path is put under /app, so they can't climb out of it.
    expect(parseDeepLink('wren://app/%2e%2e/api/device/unlink')).toBe('/app/api/device/unlink');
  });

  it('sanitizes renderer-supplied navigation paths to /app', () => {
    expect(safeAppPath('/app/s/abc?approval=1')).toBe('/app/s/abc?approval=1');
    expect(safeAppPath('/login')).toBe('/app');
    expect(safeAppPath('//evil.example/app')).toBe('/app');
    expect(safeAppPath('/app/../secret')).toBe('/app');
    expect(safeAppPath('/app/%2e%2e/secret')).toBe('/app');
    expect(safeAppPath('/apple')).toBe('/app');
    expect(safeAppPath('/app?compose=1')).toBe('/app?compose=1');
    expect(safeAppPath(null)).toBe('/app');
  });
});
