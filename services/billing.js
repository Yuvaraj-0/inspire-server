import { randomUUID } from 'node:crypto';
import { catalog, defaultProvider, providerFor } from '../models/BillingCatalog.js';
import { plans } from '../config/plans.js';
import Subscription from '../models/Subscription.js';
import {billingProvider as getRazorpay,billingConfig,ready} from './platformBilling.js';
import { fail } from '../middleware/tenant.js';

const terminal = ['cancelled', 'completed', 'expired'];
const states = ['created', 'authenticated', 'active', 'pending', 'halted', 'paused', ...terminal];
export const pendingUpgrade = status => ['creating', 'created', 'authenticated'].includes(status);

export function whatsappNumber(value = '') {
  const digits = value.trim().replace(/[ ()-]/g, '');
  // wa.me requires an international number; accept local Indian mobile numbers too.
  if (/^[6-9]\d{9}$/.test(digits)) return '91' + digits;
  return /^\+?[1-9]\d{10,14}$/.test(digits) ? digits.replace(/^\+/, '') : null;
}

const planKey = row => row.providerPlanId || defaultProvider(row.requestedTier || 'basic');

export async function verifyMonthly(rp, id, item) {
  let plan;
  try { plan = await rp.plans.fetch(id); }
  catch { throw fail(503, 'Could not verify the Razorpay plan. Check the plan ID and account.'); }
  if (!plan || plan.id !== id || plan.period !== 'monthly' || plan.interval !== 1 ||
      plan.item?.currency !== 'INR' || plan.item.amount !== item.price * 100)
    throw fail(503, 'Razorpay must match the monthly INR price for ' + item.name);
}
function checkedEntity(entity, id, row) {
  if (!entity || entity.id !== id || !id || !planKey(row) || entity.plan_id !== planKey(row) ||
      !states.includes(entity.status)) throw fail(502, 'Razorpay subscription could not be verified');
  return entity;
}

async function bindAttempt(row, entity) {
  checkedEntity(entity, entity?.id,row);
  if (entity.notes?.billing_attempt !== row.attemptId) throw fail(502, 'Subscription reference mismatch');
  await Subscription.updateOne({ _id: row._id, attemptId: row.attemptId, status: 'creating', razorpaySubId: null },
    { $set: { razorpaySubId: entity.id, status: 'created' }, $inc: { __v: 1 } });
}

// Refresh the provider snapshot after a competing writer. Never apply a snapshot
// fetched for an older subscription generation or reopen a terminal subscription.
export async function reconcile(id) {
  for (let retry = 0; retry < 5; retry++) {
    const row = await Subscription.findOne({ razorpaySubId: id });
    if (!row || terminal.includes(row.status)) return row;
    const entity = checkedEntity(await getRazorpay().subscriptions.fetch(id), id,row);
    const seconds = entity.current_end;
    const end = Number.isSafeInteger(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
    if (entity.status === 'active' && (!end || !Number.isFinite(end.valueOf()))) throw fail(502, 'Missing subscription period end');
    const updated = await Subscription.findOneAndUpdate({ _id: row.id, razorpaySubId: id, __v: row.__v ?? null },
      { $set: { plan: row.requestedTier||'basic', verifiedPremium:row.requestedTier==='premium', verifiedPlan: !!row.providerPlanId, status: entity.status, currentPeriodEnd: end },
        $inc: { __v: 1, ...((row.status !== 'active' || entity.status !== 'active' || !(row.currentPeriodEnd > new Date())) && { paymentRevision: 1 }) } },
      { returnDocument: 'after' });
    if (updated) return updated;
  }
  throw fail(503, 'Subscription is being updated. Retry shortly.');
}

async function recoverAttempt(row) {
  const from = Math.floor(row.attemptStartedAt.getTime() / 1000) - 60;
  // Bound the search to the original create window so retries remain repeatable.
  for (let skip = 0; ; skip += 100) {
    const page = await getRazorpay().subscriptions.all({ from, to: from + 3600, count: 100, skip });
    const match = page.items.find(s => s.notes?.billing_attempt === row.attemptId && s.plan_id === planKey(row));
    if (match) { await bindAttempt(row, match); return match.id; }
    if (page.items.length < 100) throw fail(409, 'Subscription creation is being confirmed. Retry shortly.');
  }
}

export async function startSubscription(userId,tier='basic', revision) {
  const list = await catalog();
  const item = list.items.find(p => p.id === tier && p.id !== 'free');
  if (!item) throw fail(404, 'Unknown billing plan');
  if (revision !== undefined && String(list.revision) !== revision)
    throw fail(409, 'Plans changed. Refresh billing to review the new price.');
  const planId = providerFor(item, billingConfig().mode);
  if (!ready()) throw fail(503, 'Subscription billing is not configured');
  const unavailable = !item.listed ? fail(409, 'This plan is no longer offered')
    : !planId ? fail(503, 'Link a matching monthly Razorpay plan before checkout')
    : revision === undefined && plans[tier]?.price !== item.price ? fail(409, 'Refresh billing to confirm the updated plan.')
    : null;
  // Existing attempts can still use their original provider ID and price.
  if (unavailable && !await Subscription.exists({ userId })) throw unavailable;
  const rp = getRazorpay();
  await Subscription.init();
  let row;
  try {
    row = await Subscription.findOneAndUpdate({ userId }, { $setOnInsert: { userId } },
      { upsert: true, returnDocument: 'after' });
  } catch (err) {
    if (err.code !== 11000) throw err;
    row = await Subscription.findOne({ userId });
  }
  if((row.requestedTier||'basic')!==tier && !terminal.includes(row.status)&&row.status!=='inactive')throw fail(409,'Finish the existing subscription before changing plans');
  if (row.status === 'creating') return resume(await recoverAttempt(row));
  if (row.razorpaySubId && !terminal.includes(row.status)) {
    const current = await reconcile(row.razorpaySubId);
    if (!current) throw fail(409, 'Subscription changed. Refresh billing.');
    if (!terminal.includes(current.status)) return checkout(current);
    row = current;
  }
  if (row.status === 'active' && row.currentPeriodEnd > new Date()) throw fail(409, 'A subscription is already active');
  if (unavailable) throw unavailable;
  await verifyMonthly(rp, planId, item);
  if ((await catalog()).revision !== list.revision) throw fail(409, 'Plans changed. Review the new price.');
  const attemptId = randomUUID();
  const claim = await Subscription.findOneAndUpdate({ _id: row.id, status: row.status, __v: row.__v ?? null },
    { $set: { requestedTier:tier,providerPlanId:planId,monthlyPrice:item.price,verifiedPlan:false,verifiedPremium:false,status: 'creating', attemptId, attemptStartedAt: new Date(), razorpaySubId: null, currentPeriodEnd: null, plan: 'free' },
      $inc: { __v: 1 } }, { returnDocument: 'after' });
  if (!claim) throw fail(409, 'Subscription is being prepared. Retry shortly.');
  let created;
  try {
    created = await rp.subscriptions.create({ plan_id: planId, total_count: 120, quantity: 1,
      customer_notify: false, notes: { billing_attempt: attemptId } });
  } catch (err) {
    // Only a definitive provider rejection permits a fresh create. A lost
    // response retains the attempt so a retry can discover the original ID.
    if ([400, 401, 403, 422].includes(err.statusCode)) {
      await Subscription.updateOne({ _id: row.id, status: 'creating', attemptId }, { $set: { status: 'inactive' } });
      throw fail(502, 'Razorpay rejected the subscription request');
    }
    throw fail(503, 'Razorpay creation is unconfirmed. Retry to recover the existing checkout.');
  }
  await bindAttempt(claim, created);
  return resume(created.id);
}

function checkout(row) {
  if (row?.status !== 'created') throw fail(409, 'An existing subscription is ' + (row?.status || 'being updated') + '. Refresh billing.');
  return { key: billingConfig().key, subscriptionId: row.razorpaySubId };
}
async function resume(id) { return checkout(await reconcile(id)); }

export async function syncWebhook(entity) {
  if (!entity.plan_id) return;
  let row = await Subscription.findOne({ razorpaySubId: entity.id });
  if (!row && typeof entity.notes?.billing_attempt === 'string') {
    row = await Subscription.findOne({ attemptId: entity.notes.billing_attempt, status: 'creating', razorpaySubId: null });
    if (row && entity.plan_id === planKey(row)) await bindAttempt(row, checkedEntity(await getRazorpay().subscriptions.fetch(entity.id), entity.id,row));
  }
  if (row && entity.plan_id === planKey(row)) await reconcile(entity.id);
}
