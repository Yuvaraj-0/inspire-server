import { createHash } from 'node:crypto';
import { Ledger, Incident } from './models.js';
import Subscription from '../models/Subscription.js';
import Store from '../models/Store.js';
import { defaultProvider } from '../models/BillingCatalog.js';
import { plans } from '../config/plans.js';
import { fail } from '../middleware/tenant.js';
const valid = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(v);
export function incident(key, kind, reference, storeId) {
  return Incident.updateOne(
    { key },
    { $set: { status: 'open', kind, reference, storeId }, $inc: { attempts: 1 } },
    { upsert: true },
  );
}
export async function post(entry) {
  if (!Number.isSafeInteger(entry.amount) || entry.amount < 0 || !Number.isFinite(+entry.at))
    throw fail(400, 'Invalid ledger event');
  const key = createHash('sha256')
    .update([entry.mode, entry.source, entry.storeId, entry.kind, entry.reference].join(':'))
    .digest('hex');
  try {
    return await Ledger.create({ ...entry, key });
  } catch (e) {
    if (e.code !== 11000) throw e;
    const saved = await Ledger.findOne({ key });
    if (saved.amount !== entry.amount || saved.payment !== entry.payment)
      throw fail(409, 'Conflicting ledger event');
    return saved;
  }
}
export async function subscriptionEvent(event, mode, provider) {
  const entity = event.payload.subscription.entity;
  const sub = await Subscription.findOne({ razorpaySubId: entity.id });
  if (!sub) return;
  const tier = sub.requestedTier || 'basic';
  if (
    entity.plan_id !== (sub.providerPlanId || defaultProvider(tier))
  )
    return;
  const store = await Store.findOne({ ownerId: sub.userId }).select('_id');
  if (!store) return;
  const at = new Date((event.created_at || entity.created_at || Math.floor(Date.now() / 1000)) * 1000);
  const base = {
    source: 'platform',
    mode,
    storeId: store.id,
    userId: sub.userId,
    plan: tier,
    subscription: entity.id,
    at,
  };
  const ref = entity.id + '-' + (event.created_at || entity.current_end || 'unknown');
  await post({ ...base, kind: event.event, reference: ref, amount: 0 });
  const payment = event.payload?.payment?.entity;
  if (event.event !== 'subscription.charged' || !payment) return;
  if (!valid(payment.id) || !Number.isSafeInteger(entity.current_end)) throw fail(400, 'Charge reference missing');
  const charge = await provider.payments.fetch(payment.id);
  if (
    charge.id !== payment.id ||
    !['captured', 'refunded'].includes(charge.status) ||
    charge.currency !== 'INR' ||
    charge.amount !== (sub.monthlyPrice ?? plans[tier]?.price) * 100 ||
    charge.amount !== payment.amount
  )
    throw fail(409, 'Charge requires reconciliation');
  await post({
    ...base,
    kind: 'capture',
    reference: charge.id,
    payment: charge.id,
    amount: charge.amount,
    periodEnd: new Date(entity.current_end * 1000),
  });
}
export async function refundEvent(event, mode, provider, storeId) {
  const refund = event.payload?.refund?.entity;
  if (!valid(refund?.id) || !valid(refund.payment_id)) throw fail(400, 'Invalid refund reference');
  const source = storeId ? 'merchant' : 'platform';
  const capture = await Ledger.findOne({
    source,
    mode,
    kind: 'capture',
    payment: refund.payment_id,
    ...(storeId && { storeId }),
  });
  if (!capture) {
    await incident('refund:' + source + ':' + refund.id, 'unmatched-refund', refund.id, storeId);
    throw fail(409, 'Original payment missing. Retry reconciliation');
  }
  let verified;
  try { verified = await provider.refunds.fetch(refund.id); }
  catch { throw fail(503,'Refund verification unavailable. Retry the provider event.'); }
  if (storeId && event.event==='refund.failed' && verified.status==='failed' && verified.id===refund.id &&
    verified.payment_id===capture.payment && verified.currency==='INR' && verified.amount===refund.amount &&
    verified.amount>0 && verified.amount<=capture.amount) return verified;
  if (
    verified.id !== refund.id ||
    verified.payment_id !== capture.payment ||
    verified.status !== 'processed' ||
    verified.currency !== 'INR' ||
    verified.amount !== refund.amount ||
    verified.amount > capture.amount
  )
    throw fail(409, 'Refund requires reconciliation');
  await post({
    mode,
    source,
    kind: 'refund',
    ...(storeId && valid(verified.notes?.returnCaseId) && { returnCaseId: verified.notes.returnCaseId }),
    reference: refund.id,
    payment: capture.payment,
    subscription: capture.subscription,
    userId: capture.userId,
    storeId: capture.storeId,
    plan: capture.plan,
    amount: verified.amount,
    at: new Date((event.created_at || verified.created_at) * 1000),
  });
  await Incident.updateOne({ key: 'refund:' + source + ':' + refund.id }, { $set: { status: 'resolved' } });
  return verified;
}
