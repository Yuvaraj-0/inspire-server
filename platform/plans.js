import mongoose from 'mongoose';
import { z } from 'zod';
import { BillingCatalog, catalog, providerFor } from '../models/BillingCatalog.js';
import { isPlan } from '../config/plans.js';
import { billingProvider, ready, billingConfig } from '../services/platformBilling.js';
import { fail } from '../middleware/tenant.js';
import { transactions } from '../services/inventory.js';
import { audit } from './access.js';
import { verifyMonthly } from '../services/billing.js';
import { automaticTestPlans, linkTestPlan } from '../services/testPlans.js';

const schema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  name: z.string().trim().min(2).max(40).regex(/^[\p{L}\p{N}][\p{L}\p{N} &+.-]*$/u),
  tier: z.enum(['free', 'basic', 'premium']),
  productLimit: z.number().int().min(1).max(100000).nullable(),
  price: z.number().int().min(0).max(1000000),
  listed: z.boolean(),
  providerId: z.string().trim().regex(/^(?:plan_[A-Za-z0-9_-]{1,80})?$/).optional(),
  revision: z.number().int().nonnegative(),
  create: z.boolean(),
  reason: z.string().trim().min(5).max(240),
}).strict();

export async function getPlans(req, res) {
  const { items, revision } = await catalog();
  const { mode } = billingConfig();
  res.json({ revision, mode, ready: ready(), automaticTestPlans: automaticTestPlans(), items: items.map(p => ({
    ...p, providerId: p.providerId || '', effectiveId: providerFor(p, mode) || '',
  })) });
}

export async function savePlan(req, res) {
  const input = schema.safeParse(req.body);
  if (!input.success) throw fail(400, 'Check the plan name, code, price, product limit, provider ID and reason');
  const { create, revision, reason, ...item } = input.data;
  const { id, price, tier, name, providerId } = item;
  if (id === 'premium') item.productLimit = null;
  else if (item.productLimit === null) throw fail(400, 'Supply a product limit for this plan');
  const list = await catalog();
  const previous = list.items.find(p => p.id === id);
  if (list.revision !== revision || create === !!previous)
    throw fail(409, 'The catalog changed or that code already exists. Refresh and try again.');
  if (['automatic', 'constructor', 'prototype'].includes(id) ||
      (previous && previous.tier !== tier) || (isPlan(id) && !item.listed))
    throw fail(400, 'Keep built-in plans listed and preserve the original benefits group');
  if (id === 'free' ? price !== 0 || providerId : tier === 'free' || price < 1)
    throw fail(400, 'Free must stay at ₹0. Paid plans require a positive monthly price.');
  if (list.items.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase()))
    throw fail(409, 'A plan already uses that name');
  const { mode } = billingConfig();
  // Older editors may resend the old ID on a price change. Only a distinct,
  // explicitly supplied ID is a manual override and it must still be verified.
  const automatic = price > 0 && automaticTestPlans() &&
    (!providerId || providerId === previous?.providerId || providerId === providerFor(previous, mode));
  const reprice = previous?.price !== price;
  const keepLink = !reprice && (automatic || providerId === undefined || providerId === previous?.providerId);
  if (keepLink) {
    item.providerId = previous.providerId;
    item.providerMode = previous.providerMode;
  }
  const describe = p => p ? [p.name, p.tier, '₹' + p.price, p.productLimit === null ? 'Unlimited products' : p.productLimit + ' products',
    p.listed ? 'listed' : 'hidden', p.providerId || 'default'].join(' · ') : 'new';
  const log = { target: id, reason, change: describe(previous) + ' → ' + describe(item) };
  const action = create ? 'create-plan' : 'edit-plan';
  await audit(req, action, 'requested', log);
  const items = create ? [...list.items, item] : list.items.map(p => p.id === id ? item : p);
  const save = async () => {
    const result = await BillingCatalog.updateOne({ _id: 'monthly', revision },
      { $set: { items }, $inc: { revision: 1 } }, { upsert: revision === 0 });
    if (!result.modifiedCount && !result.upsertedCount) throw fail(409, 'Catalog changed. Refresh before saving.');
    await audit(req, action, 'success', log);
  };
  try {
    if (automatic && reprice) {
      await linkTestPlan(item);
    } else if (providerId && !keepLink) {
      if (!ready()) throw fail(503, 'Configure Razorpay before linking a provider plan');
      await verifyMonthly(billingProvider(), providerId, item);
      item.providerMode = mode;
    }
    const linked = providerFor(item, mode);
    if (linked && list.items.some(p => p.id !== id && providerFor(p, mode) === linked))
      throw fail(409, 'This provider plan is already linked to another offer');
    log.change = describe(previous) + ' → ' + describe(item);
    if (transactions()) await mongoose.connection.transaction(save);
    else await save();
  } catch (err) {
    await audit(req, action, 'failed', log);
    if (err.code === 11000) throw fail(409, 'Catalog changed. Refresh before saving.');
    throw err;
  }
  res.status(create ? 201 : 200).json({ ok: true, revision: revision + 1, testPlanLinked: automatic && reprice });
}
