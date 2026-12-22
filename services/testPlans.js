import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { developmentPlansEnabled, fail } from '../middleware/tenant.js';
import { providerFor } from '../models/BillingCatalog.js';
import { billingConfig, billingProvider, ready } from './platformBilling.js';
import { verifyMonthly } from './billing.js';

// Reserve each offer/price before the external request. Keep the reservation
// across catalog conflicts, retries, and restarts, outside Mongo transaction retries.
const TestPlan = mongoose.model('RazorpayTestPlan', new mongoose.Schema({
  _id: String, attempt: String, startedAt: Date, providerId: String,
}, { strict: 'throw' }));

export function automaticTestPlans() {
  return billingConfig().mode === 'sandbox' && !developmentPlansEnabled();
}

async function recover(rp, row) {
  const from = Math.floor(row.startedAt.getTime() / 1000) - 60;
  try {
    for (let skip = 0; ; skip += 100) {
      const { items } = await rp.plans.all({ from, to: from + 3600, count: 100, skip });
      const match = items.find(p => p.notes?.techvstore_attempt === row.attempt);
      if (match) return match.id;
      if (items.length < 100) return null;
    }
  } catch {
    throw fail(503, 'Could not check the previous Razorpay test plan request. Retry the save.');
  }
}

async function provision(rp, key, item) {
  const account = createHash('sha256').update(key).digest('hex');
  const _id = [account, item.id, item.price].join(':');
  const attempt = randomUUID();
  const claim = { attempt, startedAt: new Date() };
  let row;
  try {
    row = await TestPlan.findOneAndUpdate({ _id }, { $setOnInsert: claim },
      { upsert: true, returnDocument: 'after' });
  } catch (err) {
    if (err.code !== 11000) throw err;
    throw fail(409, 'Another save is preparing this test plan. Refresh and retry.');
  }
  if (row.providerId) return row.providerId;

  let providerId;
  let owner = attempt;
  if (row.attempt !== attempt) {
    // A timeout can mean Razorpay created the plan but we lost its response.
    providerId = await recover(rp, row);
    if (providerId) {
      owner = row.attempt;
    } else {
      if (Date.now() - row.startedAt.getTime() < 120_000)
        throw fail(409, 'Razorpay test plan creation is still pending. Retry in two minutes.');
      const result = await TestPlan.updateOne({ _id, attempt: row.attempt, providerId: null }, { $set: claim });
      if (!result.modifiedCount) throw fail(409, 'This test plan changed. Refresh and retry.');
    }
  }
  if (!providerId) {
    try {
      const created = await rp.plans.create({
        period: 'monthly', interval: 1,
        item: { name: item.name, amount: item.price * 100, currency: 'INR' },
        notes: { techvstore_offer: item.id, techvstore_attempt: attempt },
      });
      providerId = created.id;
    } catch (err) {
      if ([400, 401, 403, 422].includes(err?.statusCode)) {
        await TestPlan.deleteOne({ _id, attempt, providerId: null });
        throw fail(502, 'Razorpay rejected the test plan. Check the price and test account settings.');
      }
      throw fail(503, 'Razorpay test plan creation is unconfirmed. Retry to recover the original request.');
    }
  }
  if (typeof providerId !== 'string' || !/^plan_[A-Za-z0-9_-]{1,80}$/.test(providerId))
    throw fail(503, 'Razorpay did not return a valid test plan ID. Retry the save.');
  // Record the returned ID even if the subsequent verification request times out.
  const saved = await TestPlan.updateOne({ _id, attempt: owner, providerId: null }, { $set: { providerId } });
  if (!saved.modifiedCount && !await TestPlan.exists({ _id, providerId }))
    throw fail(409, 'This test plan changed. Refresh and retry.');
  return providerId;
}

export async function linkTestPlan(item) {
  const { key } = billingConfig();
  if (!automaticTestPlans() || !ready() || !key?.startsWith('rzp_test_'))
    throw fail(503, 'Configure Razorpay test billing before adding or repricing a paid plan.');
  const rp = billingProvider();
  // Returning Basic or Premium to its original price can reuse its configured plan.
  const id = providerFor({ ...item, providerId: '' }, 'sandbox') || await provision(rp, key, item);
  await verifyMonthly(rp, id, item);
  item.providerId = id;
  item.providerMode = 'sandbox';
}
