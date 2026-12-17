import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { attach, detach, hostingEnabled, inspectDomain } from '../services/domainHosting.js';
import { z } from 'zod';
import { fail, developmentPlansEnabled, planFor } from '../middleware/tenant.js';
import { verifyInlinePhoto } from '../services/image.js';
import { inlinePhoto, model, scope, preferences, preference, text, read, found } from './core.js';
import { WebsiteAsset } from '../models/StoreContent.js';
import Store from '../models/Store.js';
const Domain = model(
  'StoreDomain',
  {
    host: { type: String, unique: true },
    challenge: String,
    waiting: Boolean,
    verified: Date,
    simulation: Boolean,
    project: String, routed: Boolean, dns: Object, busyUntil: Date,
  },
  [{}],
);
const hostname = text(253)
  .toLowerCase()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
// Accept addresses pasted from the browser, but never store a path, credentials or port.
const submittedHost = text(262).transform(value =>
  value.replace(/^https?:\/\//i, '').replace(/\/$/, '')
).pipe(hostname);
function allowed(host) {
  const platform = new URL(process.env.CLIENT_BASE_URL || 'http://localhost:8080').hostname;
  return ![
    platform,
    ...(process.env.PUBLIC_STOREFRONT_URL ? [new URL(process.env.PUBLIC_STOREFRONT_URL).hostname] : []),
    'localhost', 'vercel.app', 'onrender.com',
    ...(process.env.API_ORIGIN ? [new URL(process.env.API_ORIGIN).hostname] : []),
    'local',
    'invalid',
    'example',
    'example.com',
    'example.net',
    'example.org',
    ...(process.env.PLATFORM_DOMAINS || '').split(','),
  ].map(v => v.trim().toLowerCase()).filter(Boolean).some(v => host === v || host.endsWith('.' + v) || v.endsWith('.' + host));
}
Domain.schema.index({ createdAt: 1 }, { expireAfterSeconds: 86400, partialFilterExpression: { waiting: true } });
const manual = host => process.env.SSL_READY_DOMAINS?.split(',').map(v => v.trim().toLowerCase()).includes(host);
const configured = row => row.simulation ? developmentPlansEnabled()
  : manual(row.host) || (row.routed && row.project && row.project === process.env.STOREFRONT_VERCEL_PROJECT);
const state = (row) =>
  row && {
    host: row.host,
    challenge: row.challenge,
    simulation: row.simulation,
    verified: !!row.verified, dns: row.dns, managed: !!row.project || hostingEnabled(),
    status: !row.verified ? 'Pending verification' : configured(row) ? 'Connected' :
      row.project ? 'DNS pending' : 'SSL pending',
  };
async function check(row, store) {
  if (row.simulation) return developmentPlansEnabled() && row.host === store.slug + '.test';
  try {
    return (await dns.resolveTxt('_inspire.' + row.host)).some((parts) => parts.join('') === row.challenge);
  } catch {
    return false;
  }
}
async function matchDomain(host) {
  const row = found(await Domain.findOne({ host, verified: { $ne: null } }));
  const store = found(await Store.findOne({ _id: row.storeId, isActive: true }));
  if (
    !allowed(host) ||
    !configured(row) ||
    !(await planFor(store.ownerId)).features.premiumTools ||
    !(await check(row, store))
  )
    throw fail(404, 'Domain unavailable');
  return store;
}
export async function resolveDomain(req, res) {
  const host = read(hostname, req.params.host);
  const store = await matchDomain(host);
  const platform = new URL(process.env.PUBLIC_STOREFRONT_URL || process.env.CLIENT_BASE_URL || 'http://localhost:8080').origin;
  res.set('Cache-Control', 'no-store').json({ slug: store.slug, platform });
}

export async function storefrontOrigin(req, origin) {
  if (origin === process.env.PUBLIC_STOREFRONT_URL) {
    // This platform-owned origin can serve customer accounts. Seller domains only receive guest access below.
    return req.path.startsWith('/api/public/') ||
      /^\/auth\/(?:register|login|me|providers|email\/(?:config|request|confirm))$/.test(req.path);
  }
  let url;
  try { url = new URL(origin); } catch { return false; }
  const host = url.hostname;
  const local = developmentPlansEnabled() && host.endsWith('.test');
  if (url.origin !== origin || !hostname.safeParse(host).success || (!local && origin !== 'https://' + host)) return false;
  const method = req.method === 'OPTIONS' ? req.get('access-control-request-method') : req.method;
  if (req.get('authorization') || !['GET', 'POST'].includes(method)) return false;
  if (req.path === '/api/domains/resolve/' + host) return method === 'GET';
  if (!req.path.startsWith('/api/public/')) return false;
  const store = await matchDomain(host);
  if (req.path.split('/')[3] !== store.slug) return false;
  req.mappedStore = store._id;
  return true;
}

export async function connectedHost(store, plan) {
  if (!store.isActive || (plan && !plan.features.premiumTools)) return null;
  const row = await Domain.findOne({ storeId: store._id, simulation: { $ne: true }, verified: { $ne: null } });
  if (!row || !configured(row) || !allowed(row.host) ||
      (!plan && !(await planFor(store.ownerId)).features.premiumTools) || !await check(row, store)) return null;
  return row.host;
}

async function claim(req) {
  const row = await Domain.findOneAndUpdate({ ...scope(req),
    $or: [{ busyUntil: null }, { busyUntil: { $lte: new Date() } }] },
    { $set: { busyUntil: new Date(Date.now() + 120000) } }, { returnDocument: 'after' });
  if (!row) throw fail(409, 'Domain changed or a DNS check is in progress. Refresh and retry.');
  if (row.project && row.project !== process.env.STOREFRONT_VERCEL_PROJECT) {
    await Domain.updateOne({ _id: row.id }, { $unset: { busyUntil: 1 } });
    throw fail(409, 'Hosting project changed. Contact support.');
  }
  return row;
}
export async function domainInfo(req, res) {
  res.set('Cache-Control','no-store').json({ mapping: state(await Domain.findOne(scope(req))) });
}
export async function disconnect(req, res) {
  const row = await claim(req);
  try {
    if (row.project) await detach(row.host);
    await Domain.deleteOne({ ...scope(req), _id: row.id });
    res.json({ ok: true });
  } finally {
    await Domain.updateOne({ _id: row.id }, { $unset: { busyUntil: 1 } });
  }
}
export async function branding(storeId) {
  const p = await preferences.findOne({ storeId });
  return { hideBranding: !!p?.hideBranding, footer: p?.footer || '', favicon: p?.favicon || '' };
}
export function identity(seller) {
  seller.get('/branding', async (req, res) => res.json(await branding(req.store.id)));
  seller.put('/branding', async (req, res) => {
    const data = read(
      z.object({ hideBranding: z.boolean(), footer: text(250), favicon: text(40000) }).strict(),
      req.body,
    );
    if (data.favicon && inlinePhoto.safeParse(data.favicon).success) await verifyInlinePhoto(data.favicon);
    else if (data.favicon)
      found(await WebsiteAsset.exists({ ...scope(req), url: data.favicon }));
    await preference(req, data);
    res.json({ ok: true });
  });
  seller.get('/domain', async (req, res) => {
    const row = await Domain.findOne(scope(req));
    const mapping = state(row);
    if (mapping?.verified && (!allowed(row.host) || !await check(row, req.store))) {
      mapping.status = 'Check TXT record';
      mapping.verified = false;
    }
    if (mapping && !req.store.isActive) mapping.status = 'Store inactive';
    res.set('Cache-Control', 'no-store').json({
      mapping,
      demo: developmentPlansEnabled() ? req.store.slug + '.test' : null,
    });
  });
  seller.post('/domain', async (req, res) => {
    const { host } = read(z.object({ host: submittedHost }).strict(), req.body);
    if (await Domain.exists({ $or: [scope(req), { host }] })) throw fail(409, 'This store or hostname already has a domain request.');
    if (!req.store.isActive) throw fail(409, 'Activate your store to connect a domain');
    const simulation = host.endsWith('.test');
    if (!allowed(host) || (simulation && (!developmentPlansEnabled() || host !== req.store.slug + '.test')))
      throw fail(400, 'Use your own public domain or the suggested development hostname');
    res.json(
      state(
        await Domain.create({
          ...scope(req),
          host,
          simulation,
          waiting: true,
          challenge: 'inspire=' + randomBytes(24).toString('hex'),
        }),
      ),
    );
  });
  seller.post('/domain/check', async (req, res) => {
    const row = await claim(req);
    try {
      if (!allowed(row.host) || !await check(row, req.store)) {
        await Domain.updateOne({ _id: row.id }, { $set: { verified: null, routed: false } });
        throw fail(409, 'The TXT challenge was not found. Keep the record in DNS and retry.');
      }
      row.verified = new Date();
      row.waiting = false;
      await row.save();
      if (!row.simulation && !manual(row.host) && hostingEnabled()) {
        if (!row.project) {
          await attach(row.host);
          row.project = process.env.STOREFRONT_VERCEL_PROJECT;
          await row.save();
        }
        const info = await inspectDomain(row.host);
        row.dns = info.dns;
        row.routed = info.routed;
        await row.save();
      }
      res.json(state(row));
    } finally {
      await Domain.updateOne({ _id: row.id }, { $unset: { busyUntil: 1 } });
    }
  });
  seller.delete('/domain', disconnect);
}
