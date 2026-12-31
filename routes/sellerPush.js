import { Router } from 'express';
import SellerPush from '../models/SellerPush.js';
import { pushConfig, validSubscription } from '../services/sellerPush.js';

const router = Router();
const isDevice = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const scope = req => ({ storeId: req.store._id, ownerId: req.user._id });

router.get('/', (req, res) => {
  res.json({ publicKey: req.store.isActive ? pushConfig()?.publicKey ?? null : null });
});

router.put('/', async (req, res) => {
  const config = pushConfig();
  if (!config || !req.store.isActive) return res.status(503).json({ error: 'Phone notifications are unavailable' });
  const { device, subscription, publicKey } = req.body || {};
  if (!isDevice(device) || !subscription || !validSubscription(subscription) || publicKey !== config.publicKey ||
      !Number.isFinite(req.sessionClaims.exp)) return res.status(400).json({ error: 'Invalid push subscription' });
  const expiresAt = new Date(req.sessionClaims.exp * 1000);
  const { endpoint, keys } = subscription;
  const filter = { ...scope(req), device };
  if (!await SellerPush.exists(filter) &&
      await SellerPush.countDocuments({ ...scope(req), expiresAt: { $gt: new Date() } }) >= 10) {
    return res.status(429).json({ error: 'Turn off notifications on another device first' });
  }
  try {
    await SellerPush.updateOne(filter, { $set: {
      endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh },
      expiresAt, version: req.user.sessionVersion,
    } }, { upsert: true, runValidators: true });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ error: 'Please reconnect this device' });
    throw error;
  }
  res.json({ ok: true });
});

router.delete('/', async (req, res) => {
  const device = req.body?.device;
  if (!isDevice(device)) return res.status(400).json({ error: 'Invalid device' });
  await SellerPush.deleteOne({ ...scope(req), device });
  res.json({ ok: true });
});

export default router;
