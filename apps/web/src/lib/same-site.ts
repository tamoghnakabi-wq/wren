/**
 * Whether a page of Wren's own sent this request (a form or a fetch from another site can't fake it). Safari before
 * 16.4 doesn't say where a request comes from, only (with every POST) which site's page made it.
 */
export function fromOwnPage(req: Request): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = req.headers.get('origin');
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? new URL(req.url).host;
  return !!origin && URL.canParse(origin) && new URL(origin).host === host;
}
