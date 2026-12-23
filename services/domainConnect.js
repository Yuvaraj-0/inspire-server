import { isIPv4 } from 'node:net';
import { parse } from 'tldts';
import { fail } from '../middleware/tenant.js';
import { domainTargets, hostingEnabled } from './domainHosting.js';

const origin = 'https://app.dodomain.io';
const returnUrl = 'https://techvstore.vercel.app/dashboard/settings/domain?setup=return';

export function connectEnabled() {
  return hostingEnabled() && !!process.env.DODOMAIN_SECRET_KEY?.trim().startsWith('dd_sk_');
}

// Resolve registrable domains, including suffixes like co.in. Never request
// changes to a public suffix, shared hosting zone, or private network name.
export function dnsZone(host) {
  const { domain, subdomain, isIcann, isPrivate } = parse(host, { allowPrivateDomains: true });
  if (!domain || !isIcann || isPrivate) throw fail(400, 'Enter a public domain you own or use manual setup.');
  return { domain, subdomain };
}

export async function connectSession(row) {
  const { domain, subdomain } = dnsZone(row.host);
  const { addresses, cname } = await domainTargets(row.host);
  // Match the two record shapes supported by GoDaddy Domain Connect. The
  // ownership record must be under the exact hostname, even for a subdomain.
  const route = subdomain
    ? { type: 'CNAME', host: subdomain, value: cname?.replace(/\.$/, '') }
    : { type: 'A', host: '@', value: addresses.find(isIPv4) };
  if (!route.value || (subdomain && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(route.value))) {
    throw fail(503, 'No compatible hosting target is available. Use manual setup or contact support.');
  }
  const proofHost = '_dodomain-challenge' + (subdomain ? '.' + subdomain : '');
  const records = [route, { type: 'TXT', host: proofHost, value: row.challenge }];
  // Only Vercel can request a supplemental ownership check. Some providers
  // switch to guided setup for this less common record shape.
  for (const record of row.dns?.verification || []) {
    const name = record.name?.toLowerCase().replace(/\.$/, '');
    if (![ '_vercel.' + domain, '_vercel.' + row.host ].includes(name) || !record.value) {
      throw fail(409, 'Use manual setup for the extra verification record.');
    }
    records.push({ type: 'TXT', host: name.slice(0, -domain.length - 1), value: record.value });
  }
  let response, data;
  try {
    response = await fetch(origin + '/api/v1/sessions', {
      method: 'POST', signal: AbortSignal.timeout(12000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + process.env.DODOMAIN_SECRET_KEY.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain, records, returnUrl }),
    });
    if (response.ok) data = await response.json();
  } catch { /* Provider payloads and credentials must never be logged. */ }
  if (response?.status === 429 || response?.status === 402) {
    throw fail(503, 'Automatic setup has reached its limit. Retry later or use manual setup.');
  }
  if (!response?.ok || typeof data?.connectUrl !== 'string' ||
      !/^https:\/\/app\.dodomain\.io\/connect\/dd_sess_[a-zA-Z0-9_-]+$/.test(data.connectUrl)) {
    throw fail(503, 'Automatic setup is unavailable. Retry or use manual setup.');
  }
  // Never persist the provider session URL or put it in a shared cache.
  return data.connectUrl;
}
