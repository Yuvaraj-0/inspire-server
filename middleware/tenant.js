import { catalog, benefits } from '../models/BillingCatalog.js';
import { plans, subscriptionPlan } from '../config/plans.js';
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

export async function planFor(userId, knownCatalog) {
  const development = developmentPlansEnabled();
  const [list, store, subscription] = await Promise.all([
    knownCatalog || catalog(),
    Store.findOne({ ownerId: userId }).select('manualPlan developmentPlan grantPlan grantUntil').lean(),
    development ? null : Subscription.findOne({ userId }).lean(),
  ]);
  const paid = subscriptionPlan(subscription);
  let automatic;
  if (development) {
    automatic = { ...benefits(list, store?.developmentPlan), status: 'development', currentPeriodEnd: null };
  } else if (store?.grantPlan && store.grantUntil > new Date() && paid === 'free') {
    automatic = { ...benefits(list, store.grantPlan), status: 'complimentary', currentPeriodEnd: store.grantUntil };
  } else {
    automatic = {
      ...benefits(list, paid),
      subscriptionPrice: subscription && (subscription.monthlyPrice ?? plans[subscription.requestedTier || 'basic']?.price),
      requestedTier: subscription?.requestedTier || 'basic',
      status: subscription?.status || 'inactive', currentPeriodEnd: subscription?.currentPeriodEnd || null,
    };
  }
  // Access can be assigned independently of provider payments and expiring grants.
  if (!store?.manualPlan) return automatic;
  return {
    ...benefits(list, store.manualPlan), status: 'manual', currentPeriodEnd: null,
    automaticPlan: automatic.plan, automaticStatus: automatic.status,
  };
}

export async function checkProductLimit(req, res, next) {
  const { limit } = await planFor(req.store.ownerId);
  if (limit !== null && await Product.countDocuments({ storeId: req.store._id }) >= limit) throw fail(402, 'Product limit reached');
  req.productLimit = limit;
  next();
}

// Each available slot has a unique index within its store. Competing inserts retry.
export async function insertProduct(fields, limit) {
  await Product.init();
  // Unlimited products need no numbered slot. Finite plans still count every row after a downgrade.
  if (limit === null) return Product.create(fields);
  if (!Number.isSafeInteger(limit) || limit < 1) throw fail(402, 'Product limit unavailable');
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
