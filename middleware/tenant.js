import { capabilities, subscriptionPlan } from '../config/plans.js';
import Store from '../models/Store.js';
import Product from '../models/Product.js';
import Subscription from '../models/Subscription.js';

export function fail(status, message) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

export async function getMyStore(req, res, next) {
  req.store = await Store.findOne({ ownerId: req.user._id });
  if (!req.store) throw fail(404, 'Create a store to continue');
  next();
}

export async function legacyStore(req, res, next) {
  req.isLegacy=true;
  req.store = await Store.findOne({ legacy: true });
  if (!req.store?.isActive) throw fail(404, 'Store not found');
  next();
}

export function developmentPlansEnabled() {
  return process.env.NODE_ENV === 'development' && process.env.DEV_PLAN_SWITCHING === 'true';
}

export async function planFor(userId) {
  if (developmentPlansEnabled()) {
    const store = await Store.findOne({ ownerId: userId }).select('+developmentPlan').lean();
    return { ...capabilities(store?.developmentPlan), status: 'development', currentPeriodEnd: null };
  }
  const [subscription,grant] = await Promise.all([Subscription.findOne({userId}),Store.findOne({ownerId:userId,grantUntil:{$gt:new Date()}}).select('+grantPlan +grantUntil')]);
  if (grant?.grantPlan && subscriptionPlan(subscription)==='free') return {...capabilities(grant.grantPlan),status:'complimentary',currentPeriodEnd:grant.grantUntil};
  return { ...capabilities(subscriptionPlan(subscription)), requestedTier:subscription?.requestedTier||'basic',
    status: subscription?.status || 'inactive', currentPeriodEnd: subscription?.currentPeriodEnd || null };
}

export async function checkProductLimit(req, res, next) {
  const { limit } = await planFor(req.store.ownerId);
  if (await Product.countDocuments({ storeId: req.store._id }) >= limit) throw fail(402, 'Product limit reached');
  req.productLimit = limit;
  next();
}

// Each available slot has a unique index within its store. Competing inserts retry.
export async function insertProduct(fields, limit) {
  await Product.init();
  for (;;) {
    const products = await Product.find({ storeId: fields.storeId }).select('_id +slot').lean();
    if (products.length >= limit) throw fail(402, 'Product limit reached');
    const occupied = new Set(products.map(p => p.slot));
    let slot = 0;
    while (occupied.has(slot)) slot++;
    try { return await Product.create({ ...fields, slot }); }
    catch (err) { if (err.code !== 11000 || !err.keyPattern?.slot) throw err; }
  }
}
