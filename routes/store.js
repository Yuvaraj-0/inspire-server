import { Router } from 'express';
import Store, { RESERVED_STORE_SLUGS, STORE_SLUG_PATTERN } from '../models/Store.js';
import { connectedHost, disconnect, domainInfo } from '../premium/identity.js';
import { protect } from '../middleware/auth.js';
import { fail, getMyStore, planFor } from '../middleware/tenant.js';

const router = Router();
const editable = new Set(['name', 'slug', 'whatsapp', 'logo']);

function normalizeSlug(value) {
  const slug = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (RESERVED_STORE_SLUGS.has(slug)) throw fail(400, 'This store URL is reserved');
  if (!STORE_SLUG_PATTERN.test(slug)) throw fail(400, 'Use 3–30 letters, numbers, or hyphens');
  return slug;
}

function readSettings(body) {
  if (!body || Array.isArray(body) || !Object.keys(body).length) throw fail(400, 'Enter store settings');
  const settings = {};
  for (const [key, value] of Object.entries(body)) {
    if (!editable.has(key)) throw fail(400, 'Only name, slug, whatsapp and logo can be changed');
    if (typeof value !== 'string') throw fail(400, 'Store settings must be text');
    settings[key] = value.trim();
  }
  if ('slug' in settings) settings.slug = normalizeSlug(settings.slug);
  if (settings.logo) {
    if (!URL.canParse(settings.logo) || !['http:', 'https:'].includes(new URL(settings.logo).protocol)) {
      throw fail(400, 'Enter an HTTP or HTTPS URL for the logo');
    }
  }
  return settings;
}

router.use(protect);
router.get('/domain', getMyStore, domainInfo);
router.delete('/domain', getMyStore, disconnect);

router.get('/slug-available', async (req, res) => {
  const slug = normalizeSlug(req.query.slug);
  const taken = await Store.exists({ slug, ownerId: { $ne: req.user._id } });
  res.json({ slug, available: !taken });
});

router.post('/', async (req, res) => {
  const fields = readSettings(req.body);
  await Store.init();
  const store = await Store.create({ ...fields, ownerId: req.user._id });
  res.status(201).json(await settings(store, true));
});

async function settings(store, created = false) {
  const result = store.toJSON();
  const plan = await planFor(store.ownerId);
  result.canConnectDomain = !!plan.features.premiumTools;
  const host = !created && await connectedHost(store, plan);
  if (host) {
    result.customDomain = host;
    result.publicUrl = 'https://' + host;
  } else if (process.env.PUBLIC_STOREFRONT_URL) {
    result.publicUrl = process.env.PUBLIC_STOREFRONT_URL + '/s/' + store.slug;
  }
  return result;
}

router.get('/me', async (req, res) => {
  const store = await Store.findOne({ ownerId: req.user._id });
  if (!store) throw fail(404, 'Store not found');
  res.set('Cache-Control', 'no-store').json(await settings(store));
});

router.put('/me', async (req, res) => {
  const fields = readSettings(req.body);
  await Store.init();
  const store = await Store.findOneAndUpdate(
    { ownerId: req.user._id }, { $set: fields }, { returnDocument: 'after', runValidators: true }
  );
  if (!store) throw fail(404, 'Store not found');
  res.set('Cache-Control', 'no-store').json(await settings(store));
});

router.use((error, req, res, next) => {
  if (error.code === 11000) {
    return res.status(409).json({ error: error.keyPattern?.slug ? 'Store URL is already taken' : 'You already have a store' });
  }
  if (error.name === 'ValidationError') return res.status(400).json({ error: 'Invalid store settings' });
  if (error.publicMessage) return res.status(error.status).json({ error: error.message });
  res.status(500).json({ error: 'Unable to access store settings' });
});

export default router;
