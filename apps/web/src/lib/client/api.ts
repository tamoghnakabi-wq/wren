'use client';

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}

/** Shows the "confirm it's you" dialog (StepUpProvider); resolves true once verified. */
let stepUpHandler: (() => Promise<boolean>) | null = null;
export function setStepUpHandler(h: (() => Promise<boolean>) | null) {
  stepUpHandler = h;
}

/** What to say when the answer to a failed request didn't come from Wren's own API. */
export function outsideError(status: number): string {
  if (status === 413) return 'That’s too large to send.';
  if (status >= 500) return `Wren isn’t answering right now (${status}). Try again in a moment.`;
  return `Request failed (${status})`;
}

/** The request never got an answer: offline, or cut off. The browser's own words ("Failed to fetch", "Load failed") aren't for the user. */
export const UNREACHABLE = 'Couldn’t reach Wren. Check your connection and try again.';

async function reach(path: string, init: RequestInit): Promise<{ res: Response; text: string }> {
  try {
    const res = await fetch(path, init);
    return { res, text: await res.text() };
  } catch (e) {
    if (e instanceof TypeError) throw new ApiError(UNREACHABLE, 0, 'unreachable');
    throw e; // stopped on purpose (AbortError)
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; form?: FormData; signal?: AbortSignal } = {}, retried = false): Promise<T> {
  const { res, text } = await reach(path, {
    method: opts.method ?? (opts.body || opts.form ? 'POST' : 'GET'),
    headers: opts.form ? undefined : { 'content-type': 'application/json' },
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    credentials: 'same-origin',
    signal: opts.signal,
  });
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Not Wren's own answer: the hosting platform's or a proxy's error page. Its text isn't for the user
    // ("Request Entity Too Large FUNCTION_PAYLOAD_TOO_LARGE syd1::…" was shown as it came).
    data = null;
  }
  if (!res.ok) {
    const d = data as { error?: string; code?: string } | null;
    // A sensitive action wants a fresh second step: ask for it, then try once more.
    if (res.status === 403 && d?.code === 'step_up_required' && stepUpHandler && !retried && (await stepUpHandler())) return api<T>(path, opts, true);
    // Two-step sign-in isn't finished in this session (e.g. it was turned on in another tab).
    if (res.status === 403 && d?.code === 'mfa_required' && typeof window !== 'undefined') {
      // A full page load on purpose: leave the app (and its data subscriptions) behind.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign(`/auth/mfa?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    }
    // This sign-in was ended elsewhere (signed out, revoked): drop it and go to the sign-in page.
    if (res.status === 401 && d?.code === 'session_ended' && typeof window !== 'undefined') {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign('/auth/signout');
    }
    throw new ApiError(d?.error ?? outsideError(res.status), res.status, d?.code);
  }
  // A captive portal or a proxy can answer with a login page and HTTP 200.
  // Don't clear a draft or report a successful change without a JSON reply.
  if (!data || typeof data !== 'object') throw new ApiError('Wren didn’t confirm the request. Check your connection.', res.status, 'invalid_response');
  return data as T;
}
