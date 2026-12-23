import { fail } from '../middleware/tenant.js';

// Use only the project explicitly configured for storefronts. Never fetch seller-provided URLs.
export function hostingEnabled() {
  return !!(process.env.STOREFRONT_VERCEL_TOKEN && process.env.STOREFRONT_VERCEL_PROJECT);
}
const project = () => encodeURIComponent(process.env.STOREFRONT_VERCEL_PROJECT);
async function provider(path, method = 'GET', body, allowMissing = false) {
  if (!hostingEnabled()) throw fail(503, 'Ask support to reconnect domain hosting.');
  const url = new URL('https://api.vercel.com' + path);
  if (process.env.STOREFRONT_VERCEL_TEAM) url.searchParams.set('teamId', process.env.STOREFRONT_VERCEL_TEAM);
  if (path.endsWith('/config')) url.searchParams.set('projectIdOrName', process.env.STOREFRONT_VERCEL_PROJECT);
  let response;
  try {
    response = await fetch(url, {
      method, signal: AbortSignal.timeout(10000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + process.env.STOREFRONT_VERCEL_TOKEN, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw fail(503, 'Hosting is temporarily unavailable. Retry verification.'); }
  if (response.status === 404 && allowMissing) return null;
  if (response.status === 409) throw fail(409, 'This address is already attached to a project. Contact support.');
  if (!response.ok) throw fail(503, 'Hosting could not complete that request. Check DNS or contact support.');
  if (method === 'DELETE') return null;
  return response.json();
}
const domainPath = host => '/v9/projects/' + project() + '/domains/' + encodeURIComponent(host);
export async function attach(host) {
  const result = await provider('/v10/projects/' + project() + '/domains', 'POST', { name: host });
  if (result?.name !== host) throw fail(503, 'Unexpected domain response');
}
export async function detach(host) {
  await provider(domainPath(host), 'DELETE', undefined, true);
}
// Vercel can recommend project-specific records before the host is attached.
// This is read-only. Attachment always waits until our own TXT proof is live.
export async function domainTargets(host) {
  const config = await provider('/v6/domains/' + encodeURIComponent(host) + '/config');
  const best = values => values?.find(v => Number(v.rank) === 1)?.value ?? values?.[0]?.value;
  const addresses = best(config.recommendedIPv4);
  return {
    ready: config.misconfigured === false,
    addresses: Array.isArray(addresses) ? addresses : [],
    cname: best(config.recommendedCNAME),
  };
}
export async function inspectDomain(host) {
  let info = await provider(domainPath(host));
  if (info.name !== host || info.redirect) throw fail(409, 'Ask support to check domain routing.');
  if (!info.verified) {
    try { info = await provider(domainPath(host) + '/verify', 'POST'); }
    catch (err) { if (!info.verification?.length) throw err; }
  }
  const { ready, addresses, cname } = await domainTargets(host);
  return {
    routed: info.name === host && info.verified === true && ready,
    dns: {
      verification: (info.verification || []).filter(v => v.type === 'TXT').map(v => ({ name: v.domain, value: v.value })),
      addresses, cname,
    },
  };
}
