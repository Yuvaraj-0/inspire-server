import mongoose from 'mongoose';
import { plans, isPlan } from '../config/plans.js';

// One versioned list makes a price, provider ID and quota change atomic.
const item = new mongoose.Schema({
  id: String, name: String, tier: String, productLimit: Number, price: Number,
  providerId: String, providerMode: String, listed: Boolean,
}, { _id: false, strict: 'throw' });
export const BillingCatalog = mongoose.model('BillingCatalog', new mongoose.Schema({
  _id: String, revision: Number, items: [item],
}, { timestamps: true, strict: 'throw' }));

export function defaultProvider(id) {
  const { RAZOR_BASIC_PLAN_ID: basic, RAZOR_PREMIUM_PLAN_ID: premium } = process.env;
  if (id === 'basic') return basic;
  if (id === 'premium' && premium !== basic) return premium;
}

export async function catalog() {
  const doc = await BillingCatalog.findById('monthly').lean();
  const rows = doc?.items ?? Object.values(plans).map(({ id, name, price, productLimit }) =>
    ({ id, name, tier: id, price, productLimit, listed: true }));
  // Older catalogs store a numeric Premium quota. Preserve custom offers and prices.
  return { revision: doc?.revision ?? 0, items: rows.map(row =>
    row.id === 'premium' ? { ...row, productLimit: null } : row) };
}

export function providerFor(item, mode) {
  if (!item || mode === 'off') return;
  if (item.providerId) return item.providerMode === mode ? item.providerId : undefined;
  if (isPlan(item.id) && item.price === plans[item.id].price) return defaultProvider(item.id);
}

export function benefits(list, id) {
  const item = list.items.find(p => p.id === id) ?? list.items.find(p => p.id === 'free');
  return { plan: item.id, tier: item.tier, planName: item.name, limit: item.productLimit,
    features: plans[item.tier].features };
}
