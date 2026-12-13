import { lookup as dnsLookup } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { isPrivateAddress } from './ip';
import { htmlToText } from './text';
import { clipMiddle } from './transcript';

export { isPrivateAddress };

// web.fetch with an SSRF guard. The cloud control plane runs this on our own
// servers, so it must never reach private networks or metadata endpoints.
// The address check runs again at connect time (see guardedFetch), covering both
// DNS lookups and raw IP literals (which Node's net.connect skips lookup for).

/** DNS lookup used at connect time: refuses names that resolve to private addresses. */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  if (!hostname || isBlockedHostname(hostname)) {
    const e = new Error(`${hostname || 'host'} resolves to a private network address and is blocked.`) as NodeJS.ErrnoException;
    e.code = 'EPRIVATE';
    return (callback as (e: Error | null) => void)(e);
  }
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null) => void)(err);
    const list = addresses as { address: string; family: number }[];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      const e = new Error(`${hostname} resolves to a private network address and is blocked.`) as NodeJS.ErrnoException;
      e.code = 'EPRIVATE';
      return (callback as (e: Error | null) => void)(e);
    }
    if ((options as { all?: boolean }).all) return (callback as (e: null, a: typeof list) => void)(null, list);
    (callback as (e: null, a: string, f: number) => void)(null, list[0].address, list[0].family);
  });
};

/** Hostnames that never leave the local network or cloud metadata service. */
function isBlockedHostname(raw: string): boolean {
  const host = raw.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return host === 'localhost' || host === 'metadata.google.internal' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal');
}

let publicAgent: Agent | undefined;

/** fetch that can only connect to public addresses (checked when the socket opens, for both names and IP literals). */
export const guardedFetch = ((input: string | URL, init?: RequestInit) => {
  if (!publicAgent) {
    const baseConnect = buildConnector({ lookup: publicOnlyLookup });
    publicAgent = new Agent({
      connect(opts, cb) {
        if (opts.protocol !== 'http:' && opts.protocol !== 'https:') {
          return cb(new Error('Only http(s) URLs are allowed.'), null);
        }
        const host = String(opts.hostname ?? '').replace(/^\[|\]$/g, '').replace(/\.+$/, '');
        if (!host || isBlockedHostname(host) || (isIP(host) !== 0 && isPrivateAddress(host))) {
          const e = new Error(`${host || 'host'} resolves to a private network address and is blocked.`) as NodeJS.ErrnoException;
          e.code = 'EPRIVATE';
          return cb(e, null);
        }
        return baseConnect(opts, cb);
      },
    });
  }
  return undiciFetch(input as string, { ...(init as object), dispatcher: publicAgent } as Parameters<typeof undiciFetch>[1]);
}) as unknown as typeof fetch;

export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid URL.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed.');
  if (u.username || u.password) throw new Error('URLs with credentials are not allowed.');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || isBlockedHostname(host)) throw new Error('That host is not reachable from the cloud agent.');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('That host resolves to a private network address and is blocked.');
  return u;
}

export interface FetchOptions {
  maxChars?: number;
  guard?: boolean; // apply the SSRF guard (cloud)
  userAgent?: string;
  timeoutMs?: number;
  /** The task's Stop: ends the fetch wherever it is, as the time limit does. */
  signal?: AbortSignal;
}

export async function fetchReadable(url: string, o: FetchOptions = {}): Promise<{ output: string; status: number; finalUrl: string; title?: string }> {
  const maxChars = Math.min(Math.max(o.maxChars ?? 40_000, 1000), 120_000);
  let current = url;
  let res: Response | undefined;
  const ms = o.timeoutMs ?? 25_000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new DOMException(`The page took longer than ${Math.ceil(ms / 1000)} s to load, so the fetch was stopped.`, 'TimeoutError')), ms);
  // One signal for the time limit and the caller's Stop, for every step of the fetch.
  const signal = o.signal ? AbortSignal.any([ctl.signal, o.signal]) : ctl.signal;
  try {
    for (let hop = 0; hop < 6; hop++) {
      // The address check is a DNS lookup that takes no signal: a resolver that stalls must not hold
      // the tool past its time limit or a Stop (W-196). The connection checks the address again.
      if (o.guard) await untilAborted(() => assertPublicUrl(current), signal);
      res = await (o.guard ? guardedFetch : fetch)(current, {
        redirect: 'manual',
        signal,
        headers: {
          'user-agent': o.userAgent ?? 'Mozilla/5.0 (compatible; WrenAgent/0.1; +https://github.com/tamoghnakabi-wq/wren)',
          accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
        },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        // A redirect's own body is never read: let it go now rather than at the time limit.
        await res.body?.cancel().catch(() => {});
        if (hop === 5) throw new Error(`Too many redirects (last one to ${new URL(res.headers.get('location')!, current)}).`);
        current = new URL(res.headers.get('location')!, current).toString();
        continue;
      }
      break;
    }
    if (!res) throw new Error('No response.');
    const type = res.headers.get('content-type') ?? '';
    const buf = await readLimited(res, 3_000_000);
    const body = new TextDecoder().decode(buf);
    let output: string;
    let title: string | undefined;
    if (/html|xml/.test(type) || /^\s*<(!doctype|html)/i.test(body)) {
      const r = htmlToText(body, current);
      title = r.title;
      output = (r.title ? `# ${r.title}\n\n` : '') + r.text;
    } else if (/json/.test(type)) {
      try {
        output = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        output = body;
      }
    } else if (/^text\//.test(type) || !type) {
      output = body;
    } else {
      output = `[${type} content, ${buf.byteLength} bytes — not text. Use the computer to download and process it.]`;
    }
    return { output: `URL: ${current}\nStatus: ${res.status}\n\n${clipMiddle(output, maxChars)}`, status: res.status, finalUrl: current, title };
  } finally {
    clearTimeout(timer);
  }
}

/** What `start` gives, or the signal's reason as soon as it aborts (what an aborted fetch throws); nothing starts once it has. */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    start().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function readLimited(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total >= limit) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(Math.min(total, limit));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, out.byteLength - off);
    out.set(c.subarray(0, take), off);
    off += take;
    if (off >= out.byteLength) break;
  }
  return out;
}
