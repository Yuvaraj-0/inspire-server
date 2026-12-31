import {reconcileRefund} from '../services/returns.js';
import { guestProof } from '../services/returnTerms.js';
import {serial,persistOrder,holdDesigns,releaseDesigns} from '../services/inventory.js';
import {post,refundEvent} from '../platform/ledger.js';
import {Incident} from '../platform/models.js';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import Razorpay from 'razorpay';
import { optionalAuth } from '../middleware/auth.js';
import { developmentPlansEnabled, fail } from '../middleware/tenant.js';
import { checkoutFields } from '../services/storeCheckout.js';
import Order from '../models/Order.js';
import { scope, model, oid, read, found, preferences, preference } from './core.js';
import { priced, hash, settleCoupon } from './coupons.js';
import { completed } from './customers.js';
import { combineLines } from './lines.js';
import { partnerConfig } from '../config/partner.js';
import { eligibility } from './onboarding.js';
import {
  partnerLink, partnerStore, partnerProvider, partnerRoutes, disconnectPartner, setPartnerEnabled, needsReconnect,
  onboardingHook, onboardingPending,
} from './razorpayPartner.js';
const Intent = model(
  'StorePayment',
  {
    request: String,
    buyer: oid,
    snapshot: Object,
    amount: Number,
    merchant: String,
    oauth: Boolean,
    mode: String,
    reference: String,
    state: String,
    expires: Date,
    order: oid,
    payment: String,
    failedAttempt: String,
  },
  [{ request: 1 }],
);
// Merchant-specific test accounts only. Platform subscription keys are never a fallback.
const clients = new Map();
export function merchantClient(key, secret) {
  if (!clients.has(key) || clients.get(key).secret !== secret)
    clients.set(key, { secret, rp: new Razorpay({ key_id: key, key_secret: secret }) });
  return clients.get(key).rp;
}
function provider(storeId) {
  if (process.env.NODE_ENV === 'production') return null;
  if (developmentPlansEnabled()) return { mode: 'simulation', merchant: 'local-' + storeId };
  const config = process.env.STORE_TEST_MERCHANTS;
  if (!config) return null;
  const m = JSON.parse(config)[String(storeId)];
  if (
    !m?.key?.startsWith('rzp_test_') ||
    !m.secret ||
    !m.webhook ||
    !m.account ||
    m.key === process.env.RAZOR_TEST_API_KEY
  )
    return null;
  return {
    mode: 'razorpay_test',
    merchant: m.account,
    ...{ key: m.key, secret: m.secret, webhook: m.webhook },
    rp: merchantClient(m.key, m.secret),
  };
}
const partnerMode = link => link.mode === 'live' ? 'razorpay' : 'razorpay_test';
async function activeMethod(storeId, owner, link) {
  if (link) return (await eligibility(link, owner)).enabled ? partnerMode(link) : null;
  const p = provider(storeId);
  return p && (await preferences.findOne({ storeId }))?.online ? p.mode : null;
}
export async function method(storeId, owner) {
  return activeMethod(storeId, owner, await partnerLink(storeId));
}
export async function paymentGuide(storeId, owner) {
  const config = partnerConfig();
  const link = await partnerLink(storeId);
  const decision = link && await eligibility(link, owner);
  return {
    payment: link ? decision.enabled && partnerMode(link) : await activeMethod(storeId, owner, null),
    connection: config?.checkout && config.mode,
    approval: needsReconnect(link) ? 'reconnect' : decision?.status,
  };
}
function verify(secret, message, signature) {
  if (
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(createHmac('sha256', secret).update(message).digest(), Buffer.from(signature, 'hex'))
  )
    throw fail(400, 'Invalid signature');
}
function receipt(order) {
  return {
    orderId: order.id,
    ...(order.guestTrackingKey && { guestTrackingKey: order.guestTrackingKey }),
    totalAmount: order.totalAmount,
    items: order.items,
    discount: order.discount,
    status: order.status,
    paymentMethod: order.paymentMethod,
  };
}
async function finalize(row, payment) {
  const key = { storeId: row.storeId, checkoutRequestId: row.request };
  const intent = { _id: row.id, storeId: row.storeId };
  let order = await Order.findOne(key).select('+guestTrackingKey');
  if (!order) {
    if (row.expires <= new Date()) throw fail(409, 'Payment window expired. Please contact the store.');
    const reserved = await Intent.findOneAndUpdate(
      { ...intent, $or: [{ state: 'pending' }, { state: 'confirming', payment }] },
      { $set: { state: 'confirming', payment } },
    );
    if (!reserved) {
      // A concurrent confirmation or webhook may have finished since the order lookup.
      const done = await Intent.findOne({ ...intent, state: 'successful', payment }).select('order');
      const saved = done?.order && await Order.findOne({ ...key, _id: done.order, paymentMethod: row.mode }).select('+guestTrackingKey');
      if (!saved) throw fail(409, 'Payment no longer pending');
      return receipt(saved);
    }

    const { couponId, ...fields } = row.snapshot;
    try {
      ({order}=await serial(row.storeId,()=>persistOrder({
        ...fields,
        ...key,
        paymentId:payment,testPayment:row.mode !== 'razorpay',paymentMethod: row.mode,
        ...(row.mode === 'razorpay' && { paymentStatus: 'paid', razorpayOrderId: row.reference }),
        status: 'pending',
        statusHistory: [{ status: 'pending' }],
      },couponId,row.request)));
    } catch (e) {
      if (e.code !== 11000) throw e;
      order = await Order.findOne(key).select('+guestTrackingKey');
      if (!order) throw fail(409, 'First purchase discount already used');
    }
  }
  if (order.paymentMethod !== row.mode || order.paymentId !== payment) throw fail(409, 'Checkout already completed');
  const result = await Intent.updateOne(
    { ...intent, payment, $or: [{ state: 'confirming' }, { state: 'successful', order: order.id }] },
    { $set: { state: 'successful', order: order.id }, $unset: { 'snapshot.deliveryPin': 1 } },
  );
  if (!result.matchedCount) throw fail(409, 'Payment no longer pending');
  await completed(row.storeId, row.buyer, order);
  return receipt(order);
}
async function captured(p, row, payment) {
  if (!p?.rp || p.merchant !== row.merchant || p.mode !== row.mode) throw fail(403, 'Merchant mismatch');
  const entity = await p.rp.payments.fetch(payment);
  if (
    entity.id !== payment ||
    entity.status !== 'captured' ||
    entity.order_id !== row.reference ||
    entity.currency !== 'INR' ||
    Number(entity.amount) !== row.amount
  )
    throw fail(409, 'Payment not confirmed');
  await post({mode:ledgerMode(p),source:'merchant',storeId:row.storeId,at:new Date((entity.created_at||Math.floor(Date.now()/1000))*1000),kind:'capture',reference:payment,payment,amount:row.amount});
  try{return await finalize(row,payment)}catch(error){
  await Incident.updateOne({key:'merchant:'+row.id+':'+payment},{$set:{storeId:row.storeId,reference:payment,kind:'capture-review',status:'open'}},{upsert:true});throw error;
  }
}
const ledgerMode = merchant => merchant.mode === 'razorpay' ? 'live' : 'sandbox';
function signedEvent(req, secret) {
  if (!Buffer.isBuffer(req.body)) throw fail(400, 'Invalid payload');
  verify(secret, req.body, req.get('x-razorpay-signature'));
  try {
    return JSON.parse(req.body);
  } catch {
    throw fail(400, 'Invalid payload');
  }
}
export async function partnerHook(req, res) {
  const config = partnerConfig();
  if (!config) throw fail(404, 'Partner unavailable');
  const event = signedEvent(req, config.webhook);
  if (typeof event?.account_id !== 'string') throw fail(400, 'Missing merchant');
  if (await onboardingHook(config, event)) return res.json({ received: true });
  if (!['payment.captured', 'payment.failed', 'refund.processed','refund.failed'].includes(event.event))
    return res.json({ received: true });
  const link = await partnerStore(event.account_id);
  if (!link) throw fail(403, 'Unexpected merchant');
  const merchant = await partnerProvider(link.storeId, event.account_id);
  if (!merchant) throw fail(503, 'Merchant authorization unavailable');
  return handleEvent(event, merchant, link.storeId, res);
}
export async function merchantHook(req, res) {
  const merchant = provider(req.params.storeId);
  if (!merchant?.rp) throw fail(404, 'Merchant unavailable');
  return handleEvent(signedEvent(req, merchant.webhook), merchant, req.params.storeId, res);
}
async function handleEvent(event, merchant, storeId, res) {
  if (event?.account_id !== merchant.merchant) throw fail(403, 'Unexpected merchant');
  if (event.event==='refund.processed'||event.event==='refund.failed') {
    // An OAuth account can also take payments outside this storefront.
    if (merchant.oauth && !await Intent.exists({ storeId, oauth: true, merchant: merchant.merchant,
      mode: merchant.mode, payment: String(event.payload?.refund?.entity?.payment_id) })) return res.json({ received: true });
    const payment=event.payload?.refund?.entity?.payment_id;
    if(typeof payment!=='string')throw fail(400,'Invalid payment');
    const row=await Intent.findOne({storeId,merchant:merchant.merchant,mode:merchant.mode,payment,oauth:merchant.oauth?true:{$ne:true}});
    if(!row?.order)throw fail(409,'Retry after payment confirmation');
    const verified=await refundEvent(event,ledgerMode(merchant),merchant.rp,storeId);
    await reconcileRefund({storeId,_id:row.order,paymentId:payment,paymentMethod:merchant.mode},verified);
  }
  if (event.event === 'payment.captured' || event.event === 'payment.failed') {
    const entity = event.payload?.payment?.entity;
    if (typeof entity?.id !== 'string' || typeof entity.order_id !== 'string') throw fail(400, 'Invalid payment');
    const row = await Intent.findOne({
        storeId, mode: merchant.mode, oauth: merchant.oauth ? true : { $ne: true },
        reference: entity.order_id,
        merchant: merchant.merchant,
      });
    if (merchant.oauth && !row) return res.json({ received: true });
    found(row);
    if (event.event === 'payment.failed') {
      const failed = await merchant.rp.payments.fetch(entity.id);
      if (
        failed.id !== entity.id ||
        failed.status !== 'failed' ||
        failed.order_id !== row.reference ||
        Number(failed.amount) !== row.amount ||
        failed.currency !== 'INR'
      )
        throw fail(400, 'Unexpected failure notification');
      await post({mode:ledgerMode(merchant),source:'merchant',storeId:row.storeId,at:new Date(),kind:'failed',reference:failed.id,payment:failed.id,amount:row.amount});
      await Intent.updateOne(
        { _id: row.id, storeId: row.storeId, state: 'pending' },
        { $set: { failedAttempt: entity.id } },
      );
    } else await captured(merchant, row, entity.id);
  }
  res.json({ received: true });
}
export const confirmations = Router();
const limit = rateLimit({ windowMs: 60000, limit: 30, message: { error: 'Please wait before retrying' } });
// Already initiated purchases can finish after a plan change.
confirmations.post('/:id', limit, optionalAuth, async (req, res) => {
  const body = read(
    z
      .object({
        requestId: z.string().uuid(),
        outcome: z.enum(['successful', 'failed', 'cancelled', 'pending']).optional(),
        payment: z.string().max(100).optional(),
        signature: z.string().optional(),
      })
      .strict(),
    req.body,
  );
  const row = found(
    await Intent.findOne({
      ...scope(req),
      _id: req.params.id,
      request: body.requestId,
      buyer: req.user?._id || null,
    }),
  );
  const p = row.oauth ? await partnerProvider(req.store.id, row.merchant) : provider(req.store.id);
  if (!p || row.mode !== p.mode || row.merchant !== p.merchant) throw fail(403, 'Merchant unavailable');
  if (p.mode === 'simulation') {
    if (!body.outcome) throw fail(400, 'Choose a simulation result');
    if (body.outcome === 'successful' || row.state === 'successful')
      return res.json(await finalize(row, row.reference));
    if (body.outcome !== 'pending') {
      const changed = await Intent.updateOne(
        { ...scope(req), _id: row.id, state: 'pending' },
        { $set: { state: body.outcome }, $unset: { 'snapshot.deliveryPin': 1 } },
      );
      if(changed.modifiedCount)await releaseDesigns(row);
      if (changed.modifiedCount) await settleCoupon(row.storeId, row.snapshot.couponId, row.request, false);
    }
    return res.json({ state: body.outcome });
  }
  if (!body.payment || body.outcome) throw fail(400, 'Missing payment details');
  verify(p.secret, row.reference + '|' + body.payment, body.signature);
  res.json(await captured(p, row, body.payment));
});
export function payments(shop, seller) {
  partnerRoutes(seller);
  seller.get('/payments', async (req, res) => {
    const config = partnerConfig();
    const link = await partnerLink(req.store.id);
    if (link && !link.owner.equals(req.user._id)) throw fail(403, 'Contact support to review this store account.');
    const decision = link && await eligibility(link, req.user._id);
    const pending = config && !link && await onboardingPending(req, config);
    // A previous merchant, a simulator or a test purchase cannot verify live checkout.
    const [lastCapture, rows] = await Promise.all([
      link && Intent.findOne({
        ...scope(req), oauth: true, merchant: link.merchant, mode: partnerMode(link),
        state: 'successful', order: { $ne: null },
      }).sort({ createdAt: -1 }).select('order').lean(),
      Intent.find(scope(req))
        .sort({ createdAt: -1 })
        .select('amount mode reference state order payment failedAttempt createdAt expires'),
    ]);
    res.set('Cache-Control', 'private, no-store').json({
      mode: link ? partnerMode(link) : provider(req.store.id)?.mode,
      partner: config && {
        mode: config.mode, merchant: link?.merchant, reconnect: needsReconnect(link),
        connection: link?.connection, available: config.checkout,
        status: decision?.status || (pending ? 'in_progress' : 'not_started'),
        verification: decision?.verificationStatus,
        confirmedAt: decision?.confirmedAt, ready: !!decision?.ready, testAvailable: !!decision?.testAvailable,
        autoEnable: !!decision?.autoEnable, paused: !!decision?.paused,
        lastOrder: lastCapture?.order ?? null,
      },
      enabled: decision ? decision.enabled : !!(await activeMethod(req.store.id, req.user._id, link)),
      rows,
    });
  });
  seller.put('/payments', async (req, res) => {
    const patch = read(z.object({ online: z.boolean(), merchant: z.string().optional(), mode: z.string().optional(),
      connection: z.string().optional(), testOnly: z.literal(true).optional() }).strict(), req.body);
    const link = await partnerLink(req.store.id);
    if (link) {
      if (!link.owner.equals(req.user._id) || patch.merchant !== link.merchant || patch.mode !== partnerMode(link) ||
          patch.connection !== link.connection)
        throw fail(409, 'Payment connection changed. Refresh before continuing.');
      if (patch.online && needsReconnect(link)) throw fail(409, 'Reconnect Razorpay before enabling payments.');
      if (patch.testOnly) {
        if (!patch.online || !(await eligibility(link, req.user._id)).testAvailable)
          throw fail(409, 'Test checkout is unavailable. Refresh the payment status.');
        const provider = await partnerProvider(req.store.id, link.merchant);
        if (provider?.mode !== 'razorpay_test' || !provider.key?.startsWith('rzp_test_oauth_') ||
            !await provider.rp.orders.checkAccess())
          throw fail(409, 'Could not verify Razorpay test access. Check the connection and retry.');
        // Recheck approval and access after the request. The versioned write rejects concurrent
        // changes (including token renewal), so a stale click cannot resume a paused connection.
      }
      await setPartnerEnabled(link, patch.online, patch.online && await eligibility(link, req.user._id), patch.testOnly);
    } else {
      if (patch.testOnly || patch.merchant || patch.connection || (patch.online && !provider(req.store.id))) throw fail(503, 'No merchant account connected');
      await preference(req, { online: patch.online });
    }
    res.json({ ok: true });
  });
  shop.post('/payments', limit, optionalAuth, async (req, res) => serial(req.store.id,async()=>{
    const link = await partnerLink(req.store.id);
    const active = await activeMethod(req.store.id, req.store.ownerId, link);
    if (!active) throw fail(403, 'Online payments disabled');
    if ((active === 'razorpay' || req.body?.mode) && req.body?.mode !== active)
      throw fail(409, 'Payment method changed. Reload and select a payment method.');
    const p = link ? await partnerProvider(req.store.id, link.merchant) : provider(req.store.id);
    if (!p || p.mode !== active) throw fail(403, 'Online payments disabled');
    async function stillEligible() {
      if (!link) return true;
      const latest = await partnerLink(req.store.id);
      return latest?.id === link.id && latest.connection === link.connection &&
        (await eligibility(latest, req.store.ownerId)).enabled;
    }
    const request = read(z.string().uuid(), req.body?.requestId);
    const lines = combineLines(req.body.items);
    const fields = {...checkoutFields(req.body.delivery, lines, req.user?._id || null), ...guestProof(req.body,req.user)};
    if (typeof req.body.quoteId !== 'string') throw fail(400, 'Review your order first');
    const key = { ...scope(req), request };
    const fingerprint = hash([fields.requestHash, req.body.quoteId]);
    let row = await Intent.findOne(key);
    if (!row) {
      const expires = new Date(Date.now() + 15 * 60000);
      const q = await priced(req, lines, request, expires);
      if (q.totalAmount < 1) await settleCoupon(req.store.id, q.couponId, request, false);
      if (q.quoteId !== req.body.quoteId || q.totalAmount < 1)
        throw fail(409, 'Check the latest total. Use COD for totals below ₹1.');
      const snapshot = {
        ...fields,
        requestHash: fingerprint,
        items: q.items,
        returnTerms:q.returnTerms,
        discount: q.discount,
        couponId: q.couponId,
        firstDiscount: q.first || undefined,
        totalAmount: q.totalAmount,
      };
      row = await Intent.create({
        ...key,
        snapshot,
        buyer: fields.userId,
        expires,
        state: 'creating',
        amount: Math.round(q.totalAmount * 100),
        merchant: p.merchant,
        oauth: !!p.oauth,
        mode: p.mode,
      });
      try {
        if (!await stillEligible()) throw fail(403, 'Online payments disabled');
        await holdDesigns(row);
        const reference = p.rp
          ? (await p.rp.orders.create({ amount: row.amount, currency: 'INR', receipt: row.id })).id
          : 'sim_' + randomUUID();
        if (p.oauth && !/^order_[A-Za-z0-9]+$/.test(reference)) throw fail(502, 'Invalid provider order');
        if (!await stillEligible()) throw fail(403, 'Online payments disabled');
        row.reference = reference;
        row.state = 'pending';
        await row.save();
      } catch (error) {
        await releaseDesigns(row);
        row.state = 'failed';
        row.set('snapshot.deliveryPin', undefined);
        await row.save();
        await settleCoupon(row.storeId, q.couponId, request, false);
        if (error.publicMessage||error.status===403) throw error;
        throw fail(502, 'Payment provider unavailable');
      }
    }
    if (row.snapshot.requestHash !== fingerprint || row.merchant !== p.merchant || row.mode !== p.mode || !!row.oauth !== !!p.oauth)
      throw fail(409, 'Checkout changed');
    if (row.state === 'successful')
      return res.json(receipt(found(await Order.findOne({ ...scope(req), _id: row.order }).select("+guestTrackingKey"))));
    if (row.state !== 'pending' || row.expires <= new Date()) throw fail(409, 'Start a new payment');
    if (!await stillEligible()) throw fail(403, 'Online payments disabled');
    res.json({ intent: row.id, mode: p.mode, reference: row.reference, amount: row.amount, key: p.key });
  }));
}

// Even after a downgrade, an owner can still revoke access to their own account.
export async function removePartner(req, res) {
  await serial(req.store.id, async () => {
    if (await Intent.exists({ ...scope(req), oauth: true, state: { $in: ['creating', 'pending', 'confirming'] },
      expires: { $gt: new Date() } })) throw fail(409, 'Payments are in progress. Disable checkout and retry in 15 minutes.');
    await disconnectPartner(req);
  });
  res.json({ ok: true });
}
