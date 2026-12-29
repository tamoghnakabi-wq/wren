import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceJson } from '../src/main/api';
import { ProxyModelClient } from '../src/main/remote';

vi.mock('../src/main/config', () => ({ APP_URL: 'http://localhost', loadDevice: () => ({ token: 'test' }) }));
vi.mock('../src/main/net-fetch', () => ({ netFetch: (url: string, init: RequestInit) => fetch(url, init) }));
afterEach(() => vi.unstubAllGlobals());

describe('device API responses', () => {
  it.each(['', 'null', '<html>Network sign-in</html>', '{"partial":'])('never treats an invalid response as a saved event (%s)', async (body) => {
    vi.stubGlobal('fetch', async () => new Response(body));
    await expect(deviceJson('/update', {})).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('asks the proxy for exactly the events seen by this turn, even if a follow-up was reordered', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"type":"final","turn":{"text":"ok"}}\n'));
    vi.stubGlobal('fetch', fetcher);
    const client = new ProxyModelClient('run', 'lease', 'openai');
    const events = [1, 3, 2].map((seq) => ({ id: String(seq), type: 'message' as const, seq, data: { role: 'user', text: 'private text' } }));
    await client.stream({ model: 'model', instructions: '', events, tools: [], hosted: [] }, () => {});
    const body = JSON.parse(String(fetcher.mock.calls[0][1].body));
    expect(body.throughSeq).toBe(3);
    expect(body).not.toHaveProperty('events');
  });

  it('keeps real API errors and status codes', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'Lease lost', code: 'lease_lost' }, { status: 409 }));
    await expect(deviceJson('/update', {})).rejects.toMatchObject({ code: 'lease_lost', status: 409, message: 'Lease lost' });
  });
});
