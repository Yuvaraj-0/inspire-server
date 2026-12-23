import {serial,persistOrder} from '../services/inventory.js';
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
const Intent = model(
  'StorePayment',
  {
    request: String,
    buyer: oid,
    snapshot: Object,
    amount: Number,
    merchant: String,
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
export async function method(storeId) {
  const p = provider(storeId);
  return p && (await preferences.findOne({ storeId }))?.online ? p.mode : null;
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
  let order = await Order.findOne(key);
  if (!order) {
    if (row.expires <= new Date()) throw fail(409, 'Payment window expired. Please contact the store.');
    const reserved = await Intent.findOneAndUpdate(
      { ...intent, $or: [{ state: 'pending' }, { state: 'confirming', payment }] },
      { $set: { state: 'confirming', payment } },
    );
    if (!reserved) {
      // A concurrent confirmation or webhook may have finished since the order lookup.
      const done = await Intent.findOne({ ...intent, state: 'successful', payment }).select('order');
      const saved = done?.order && await Order.findOne({ ...key, _id: done.order, paymentMethod: row.mode });
      if (!saved) throw fail(409, 'Payment no longer pending');
      return receipt(saved);
    }

    const { couponId, ...fields } = row.snapshot;
    try {
      ({order}=await serial(row.storeId,()=>persistOrder({
        ...fields,
        ...key,
        paymentId:payment,testPayment:true,paymentMethod: row.mode,
        status: 'pending',
        statusHistory: [{ status: 'pending' }],
      },couponId,row.request)));
    } catch (e) {
      if (e.code !== 11000) throw e;
      order = await Order.findOne(key);
      if (!order) throw fail(409, 'First purchase discount already used');
    }
  }
  if (order.paymentMethod !== row.mode) throw fail(409, 'Checkout already completed');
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
  await post({mode:'sandbox',source:'merchant',storeId:row.storeId,at:new Date((entity.created_at||Math.floor(Date.now()/1000))*1000),kind:'capture',reference:payment,payment,amount:row.amount});
  try{return await finalize(row,payment)}catch(error){
  await Incident.updateOne({key:'merchant:'+row.id+':'+payment},{$set:{storeId:row.storeId,reference:payment,kind:'capture-review',status:'open'}},{upsert:true});throw error;
  }
}
export async function merchantHook(req, res) {
  const merchant = provider(req.params.storeId);
  if (!merchant?.rp) throw fail(404, 'Merchant unavailable');
  verify(merchant.webhook, req.body, req.get('x-razorpay-signature'));
  let event;
  try {
    event = JSON.parse(req.body);
  } catch {
    throw fail(400, 'Invalid payload');
  }
  if (event?.account_id !== merchant.merchant) throw fail(403, 'Unexpected merchant');
  if (event.event==='refund.processed')await refundEvent(event,'sandbox',merchant.rp,req.params.storeId);
  if (event.event === 'payment.captured' || event.event === 'payment.failed') {
    const entity = event.payload?.payment?.entity;
    if (typeof entity?.id !== 'string' || typeof entity.order_id !== 'string') throw fail(400, 'Invalid payment');
    const row = found(
      await Intent.findOne({
        storeId: req.params.storeId,
        reference: entity.order_id,
        merchant: merchant.merchant,
      }),
    );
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
      await post({mode:'sandbox',source:'merchant',storeId:row.storeId,at:new Date(),kind:'failed',reference:failed.id,payment:failed.id,amount:row.amount});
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
  const p = provider(req.store.id);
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
      if (changed.modifiedCount) await settleCoupon(row.storeId, row.snapshot.couponId, row.request, false);
    }
    return res.json({ state: body.outcome });
  }
  verify(p.secret, row.reference + '|' + body.payment, body.signature);
  res.json(await captured(p, row, body.payment));
});
export function payments(shop, seller) {
  seller.get('/payments', async (req, res) => {
    const p = provider(req.store.id);
    res.json({
      mode: p?.mode,
      enabled: !!(await method(req.store.id)),
      rows: await Intent.find(scope(req))
        .sort({ createdAt: -1 })
        .select('amount mode reference state order payment failedAttempt createdAt expires'),
    });
  });
  seller.put('/payments', async (req, res) => {
    const patch = read(z.object({ online: z.boolean() }).strict(), req.body);
    if (patch.online && !provider(req.store.id)) throw fail(503, 'No merchant account connected');
    await preference(req, patch);
    res.json({ ok: true });
  });
  shop.post('/payments', limit, optionalAuth, async (req, res) => serial(req.store.id,async()=>{
    const p = provider(req.store.id);
    if (!p || !(await method(req.store.id))) throw fail(403, 'Online payments disabled');
    const request = read(z.string().uuid(), req.body?.requestId);
    const lines = combineLines(req.body.items);
    const fields = checkoutFields(req.body.delivery, lines, req.user?._id || null);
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
        mode: p.mode,
      });
      try {
        const reference = p.rp
          ? (await p.rp.orders.create({ amount: row.amount, currency: 'INR', receipt: row.id })).id
          : 'sim_' + randomUUID();
        row.reference = reference;
        row.state = 'pending';
        await row.save();
      } catch {
        row.state = 'failed';
        row.set('snapshot.deliveryPin', undefined);
        await row.save();
        await settleCoupon(row.storeId, q.couponId, request, false);
        throw fail(502, 'Payment provider unavailable');
      }
    }
    if (row.snapshot.requestHash !== fingerprint || row.merchant !== p.merchant || row.mode !== p.mode)
      throw fail(409, 'Checkout changed');
    if (row.state === 'successful')
      return res.json(receipt(found(await Order.findOne({ ...scope(req), _id: row.order }))));
    if (row.state !== 'pending' || row.expires <= new Date()) throw fail(409, 'Start a new payment');
    res.json({ intent: row.id, mode: p.mode, reference: row.reference, amount: row.amount, key: p.key });
  }));
}
