import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { z } from 'zod';
import { fail, developmentPlansEnabled, planFor } from '../middleware/tenant.js';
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
  },
  [{}],
);
const hostname = text(253)
  .toLowerCase()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
function allowed(host) {
  const platform = new URL(process.env.CLIENT_BASE_URL || 'http://localhost:8080').hostname;
  return ![
    platform,
    'localhost',
    'local',
    'invalid',
    'example',
    'example.com',
    'example.net',
    'example.org',
    ...(process.env.PLATFORM_DOMAINS || '').split(','),
  ].some((v) => host === v || host.endsWith('.' + v) || platform.endsWith('.' + host));
}
Domain.schema.index({ createdAt: 1 }, { expireAfterSeconds: 86400, partialFilterExpression: { waiting: true } });
const configured = (row) =>
  row.simulation ? developmentPlansEnabled() : !!process.env.SSL_READY_DOMAINS?.split(',').includes(row.host);
const state = (row) =>
  row && {
    host: row.host,
    challenge: row.challenge,
    simulation: row.simulation,
    status: !row.verified ? 'Pending verification' : configured(row) ? 'Connected' : 'SSL pending',
  };
async function check(row, store) {
  if (row.simulation) return developmentPlansEnabled() && row.host === store.slug + '.test';
  try {
    return (await resolveTxt('_inspire.' + row.host)).some((parts) => parts.join('') === row.challenge);
  } catch {
    return false;
  }
}
export async function resolveDomain(req, res) {
  const host = read(hostname, req.params.host);
  const row = found(await Domain.findOne({ host, verified: { $ne: null } }));
  const store = found(await Store.findOne({ _id: row.storeId, isActive: true }));
  if (
    !allowed(host) ||
    !configured(row) ||
    !(await planFor(store.ownerId)).features.premiumTools ||
    !(await check(row, store))
  )
    throw fail(404, 'Domain unavailable');
  res.set('Cache-Control', 'no-store').json({ slug: store.slug });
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
    if (data.favicon && !inlinePhoto.safeParse(data.favicon).success)
      found(await WebsiteAsset.exists({ ...scope(req), url: data.favicon }));
    await preference(req, data);
    res.json({ ok: true });
  });
  seller.get('/domain', async (req, res) =>
    res.json({
      mapping: state(await Domain.findOne(scope(req))),
      demo: developmentPlansEnabled() ? req.store.slug + '.test' : null,
    }),
  );
  seller.post('/domain', async (req, res) => {
    const { host } = read(z.object({ host: hostname }).strict(), req.body);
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
    const row = found(await Domain.findOne(scope(req)));
    const verified = await check(row, req.store);
    const current = found(
      await Domain.findOneAndUpdate(
        { ...scope(req), _id: row.id },
        { $set: { verified: verified ? new Date() : null, waiting: !verified } },
        { returnDocument: 'after' },
      ),
    );
    if (!verified) throw fail(409, 'The TXT challenge was not found. Check DNS and retry.');
    res.json(state(current));
  });
  seller.delete('/domain', async (req, res) => {
    await Domain.deleteOne(scope(req));
    res.json({ ok: true });
  });
}
