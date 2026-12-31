import mongoose from 'mongoose';
import { z } from 'zod';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { problemReasons } from '../models/ReturnPolicy.js';
import { Ledger, Incident } from '../platform/models.js';
import { incident } from '../platform/ledger.js';
import { fail } from '../middleware/tenant.js';
import { serial, atomic, move } from './inventory.js';
import { deadline, amounts, paise, hashKey } from './returnTerms.js';

export const Evidence = mongoose.model(
  'ReturnPhoto',
  new mongoose.Schema({
    storeId: mongoose.ObjectId,
    orderId: mongoose.ObjectId,
    caseId: String,
    data: { type: Buffer, select: false },
  }),
);
const id = z.string().regex(/^[a-f0-9]{24}$/);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/);
const text = z
  .string()
  .trim()
  .max(800)
  .regex(/^[^<>\x00-\x08]*$/);
const reason = text.min(1);
const quantity = z.number().int().positive();
const tracking = {
  courier: reason.max(80),
  number: reason.max(100),
  url: z
    .string()
    .max(512)
    .refine((link) => {
      if (!link) return true;
      try {
        const u = new URL(link);
        return u.protocol === 'https:' && !u.username && !u.password;
      } catch {
        return false;
      }
    })
    .optional(),
};
const create = {
  lineId: id,
  quantity,
  remedy: z.enum(['refund', 'exchange']),
  reason: z.enum([...problemReasons, 'size', 'mind', 'other']),
  message: reason,
  replacement: id.optional(),
};
const customer = { reply: { message: reason }, withdraw: {}, ship: tracking, accept: {}, decline: {} };
const seller = {
  info: { message: reason },
  reject: { message: reason },
  approve: { message: reason, quantity, returnless: z.boolean() },
  offer: { message: reason },
  cancel: { message: reason },
  note: { note: reason },
  ship: tracking,
  receive: { message: reason, restock: z.boolean() },
  dispatch: tracking,
  deliver: {},
  refund: {
    collected: z.literal(true),
    repaid: z.literal(true),
    method: z.enum(['Cash', 'UPI', 'Bank transfer', 'Simulation']),
    last4: z.string().regex(/^[a-zA-Z0-9]{4}$/),
  },
  track: { reference: z.string().regex(/^rfnd_[A-Za-z0-9_-]{1,100}$/) },
};
export function parseAction(role, action, body) {
  const admin = role === 'seller';
  const available = admin ? seller : customer;
  const fields =
    action === 'create'
      ? { ...create, ...(admin && { verified: z.literal(true) }) }
      : Object.hasOwn(available, action)
        ? { version: z.number().int().positive(), ...available[action] }
        : null;
  if (!fields) throw fail(404, 'Action not found');
  const parsed = z
    .object({ requestId, ...fields, ...(admin && action !== 'note' && { note: text.optional() }) })
    .strict()
    .safeParse(body);
  if (!parsed.success)
    throw fail(400, 'Check the required fields, quantity, reason and any tracking link (HTTPS only).');
  return parsed.data;
}
export const missing = () => fail(404, 'Return or order not found');
const conflict = (msg) => {
  throw fail(409, msg);
};
export const select = '+returnCases +returnTerms +returnRevision +testPayment';
const closed = ['withdrawn', 'rejected', 'cancelled', 'exchanged', 'refunded', 'resolved'];
export function bucket(c) {
  if (closed.includes(c.status)) return 'closed';
  if (c.status === 'requested' && c.exception) return 'exceptions';
  return (
    {
      approved: 'shipping',
      transit: 'shipping',
      received: 'received',
      replacement: 'exchanges',
      dispatched: 'exchanges',
      refund: 'refunds',
      partial: 'refunds',
      failed: 'exceptions',
      waiting: 'refunds',
    }[c.status] || 'review'
  );
}
function linesFor(order) {
  const costs = amounts(order);
  const terms = order.returnTerms;
  return order.items.map((i, index) => {
    const { term, value, gross } = costs[index];
    const lineId = String(i._id);
    const used = (order.returnCases || []).filter((c) => c.lineId === lineId && c.units);
    const available = i.quantity - used.reduce((n, c) => n + c.units, 0);
    const last = (k) =>
      term?.[k] && order.shipping?.deliveredAt ? deadline(order.shipping.deliveredAt, term[k]) : null;
    const until = last('returns'),
      swapUntil = last('exchanges');
    return {
      lineId,
      productId: String(i.productId),
      name: i.name,
      image: i.image,
      color: i.color,
      size: i.size,
      price: i.price,
      inventoryPrice:i.variantPrice??i.price,
      quantity: i.quantity,
      available,
      until,
      swapUntil,
      canReturn: !!until && until >= new Date(),
      canExchange: !!swapUntil && swapUntil >= new Date(),
      review: !terms?.policy || !order.shipping?.deliveredAt || !term,
      gross,
      value,
      unit: value === null ? null : Math.floor(value / i.quantity),
      extra: (value % i.quantity) - used.reduce((n, c) => n + c.extra, 0),
    };
  });
}
export async function view(order, admin) {
  const lines = linesFor(order);
  const products = await Product.find({
    storeId: order.storeId,
    hidden: { $ne: true },
    _id: { $in: order.items.map((l) => l.productId).filter(Boolean) },
  }).select('variants basePrice');
  for (const l of lines) {
    const product = products.find((p) => p.id === l.productId);
    l.options =
      product?.variants.flatMap((v) =>
        v.sizes
          .filter((s) => s.stock > 0 && s.price === l.inventoryPrice)
          .map((s) => ({ id: s.id, color: v.color, size: s.size, stock: s.stock })),
      ) || [];
    if (product && !product.variants.length && product.basePrice === l.inventoryPrice)
      l.options.push({ id: product.id, color: '', size: '', stock: l.available });
  }
  return {
    orderId: order.id,
    delivered: order.shipping?.deliveredAt,
    method: order.paymentMethod || 'unknown',
    test: order.testPayment || ['simulation', 'razorpay_test'].includes(order.paymentMethod),
    lines,
    policy: order.returnTerms?.policy,
    text: order.returnTerms?.text,
    cases: (order.returnCases || []).map(({ history, reserved, reference, ...c }) => ({
      ...c,
      history: history
        .filter((e) => admin || e.action !== 'note')
        .map(({ requestId, fingerprint, actor, note, provider, tracked, ...e }) => ({
          ...e,
          ...(admin && { note }),
        })),
    })),
  };
}
function assign(c, l, qty, policy) {
  c.units = qty;
  c.extra = Math.min(qty, l.extra);
  c.gross = Math.round((l.gross / l.quantity) * qty);
  c.value = l.unit === null ? null : l.unit * qty + c.extra;
  const shipping = policy?.shipping[c.reason] || policy?.shipping.standard;
  c.payer = shipping?.payer || 'seller';
  c.fee =
    c.payer === 'deduction' && !c.returnless && c.remedy === 'refund'
      ? Math.min(c.value || 0, paise(shipping.fee))
      : 0;
  c.net = c.value === null ? null : c.value - c.fee;
}
function advance(order, c) {
  if (c.remedy === 'exchange') {
    c.status = 'replacement';
    return;
  }
  const policy = order.returnTerms?.policy;
  c.status = c.net === 0 ? 'resolved' : 'refund';
  if (policy) c.estimate = [policy.minimum, policy.maximum].map((days) => deadline(new Date(), days, true));
}
function record(c, entry) {
  c.updatedAt = new Date();
  c.version++;
  c.bucket = bucket(c);
  c.history.push({ ...entry, status: c.status, at: c.updatedAt });
}
async function save(order, scope, c) {
  const filter = {
    ...scope,
    _id: order._id,
    status: 'delivered',
    returnRevision: order.returnRevision ?? null,
    'items._id': c.lineId,
  };
  if (c.version > 1) filter.returnCases = { $elemMatch: { id: c.id, lineId: c.lineId, version: c.version - 1 } };
  if (
    c.history.length > 150 ||
    order.returnCases.length > 250 ||
    Buffer.byteLength(JSON.stringify(order.returnCases)) > 6000000
  )
    throw fail(409, 'Order activity limit reached. Contact support.');
  const result = await Order.updateOne(
    filter,
    { $set: { returnCases: order.returnCases }, $inc: { returnRevision: 1 } },
    { timestamps: false },
  );
  if (!result.modifiedCount) conflict('This order changed. Refresh and try again.');
}
const ledgerScope = (order) => ({
  source: 'merchant',
  storeId: order.storeId,
  payment: order.paymentId,
  mode: order.paymentMethod === 'razorpay' ? 'live' : 'sandbox',
});
async function checkBalance(order, c) {
  if (c.net === null) conflict('Review the original payment amount with support.');
  const others = order.returnCases.filter((x) => x.id !== c.id && x.remedy === 'refund' && x.units);
  const reserved = others.reduce((n, x) => n + (x.net || 0), 0);
  let limit = paise(order.totalAmount);
  if (['razorpay', 'razorpay_test'].includes(order.paymentMethod)) {
    if (!order.paymentId) conflict('Payment verification required.');
    const entries = await Ledger.find(ledgerScope(order));
    const capture = entries.find((e) => e.kind === 'capture');
    if (!capture || capture.amount !== limit) conflict('Payment verification required.');
    const matched = order.returnCases.flatMap((x) => x.history.map((h) => h.provider));
    for (const row of entries) if (row.kind === 'refund' && !matched.includes(row.reference)) limit -= row.amount;
  }
  if (reserved + c.net > limit) conflict('Refund amount requires reconciliation.');
}

export function change(scope, role, actor, caseId, action, input, photos) {
  return serial(scope.storeId, () =>
    atomic(async (undo) => {
      const order = await Order.findOne({ ...scope, status: 'delivered' }).select(select);
      if (!order) throw missing();
      order.returnCases ??= [];
      const cases = order.returnCases;
      const admin = role === 'seller';
      const fingerprint = hashKey(JSON.stringify([role, actor, caseId, action, input, photos.map(hashKey)]));
      const prior = cases.flatMap((c) => c.history).find((e) => e.requestId === input.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) conflict('Request already used. Refresh before submitting again.');
        return;
      }
      let c = cases.find((x) => x.id === caseId);
      const lines = linesFor(order);
      const l = lines.find((x) => x.lineId === (c?.lineId ?? input.lineId));
      if (!l || (!c && action !== 'create')) throw missing();
      const policy = order.returnTerms?.policy;
      const item = order.items.id(l.lineId);
      const event = {
        role,
        actor,
        action,
        fingerprint,
        requestId: input.requestId,
        note: input.note,
        message: input.message,
      };
      if (action === 'create') {
        if (input.quantity > l.available) conflict('Those units are already in a request.');
        const issue = problemReasons.includes(input.reason);
        if (!issue && !l.review && !(input.remedy === 'exchange' ? l.canExchange : l.canReturn))
          conflict('Standard window unavailable. Report damaged, wrong or missing goods separately.');
        if (input.remedy === 'refund' && input.replacement)
          throw fail(400, 'Choose a replacement only for exchanges.');
        c = {
          id: String(new mongoose.Types.ObjectId()),
          lineId: l.lineId,
          name: l.name,
          requested: input.quantity,
          reason: input.reason,
          remedy: input.remedy,
          exception: issue || l.review,
          version: 0,
          history: [],
          photos: [],
          status: 'requested',
          paid: 0,
        };
        if (input.replacement) {
          const p = await Product.findOne({ _id: item.productId, storeId: order.storeId, hidden: { $ne: true } });
          const v = p?.variants.find((v) => v.sizes.id(input.replacement));
          const s = v?.sizes.id(input.replacement);
          if (p?.id === input.replacement && !p.variants.length && p.basePrice === l.inventoryPrice) {
            c.replacement = { productId: l.productId, color: '', size: '', price: l.inventoryPrice };
          } else {
            if (!s || s.stock < input.quantity || s.price !== l.inventoryPrice)
              conflict('Replacement unavailable. Request a refund or ask the seller to review.');
            c.replacement = { productId: l.productId, color: v.color, size: s.size, price: l.inventoryPrice, sizeId: s.id };
          }
        }
        assign(c, l, input.quantity, policy);
        cases.push(c);
        c = cases.at(-1);
        Object.assign(event, { quantity: c.requested, remedy: c.remedy, verified: admin });
      } else {
        if (c.version !== input.version) conflict('This case changed. Refresh to see the latest update.');
        const requireStatus = (...allowed) => {
          if (!allowed.includes(c.status)) conflict('Action unavailable at this stage.');
        };
        switch (action) {
          case 'note':
            break;
          case 'info':
            requireStatus('requested');
            c.status = 'info';
            break;
          case 'reply':
            requireStatus('info');
            c.status = 'requested';
            break;
          case 'withdraw':
          case 'reject':
          case 'cancel':
            if (action === 'cancel') {
              requireStatus('approved', 'replacement');
              if (c.receivedAt) conflict('This item was already received.');
            } else requireStatus('requested', 'info', 'offer');
            if (c.reserved) await move(order.storeId, c.reserved, 1, undo);
            c.reserved = null;
            c.units = 0;
            c.extra = 0;
            c.status = action === 'withdraw' ? 'withdrawn' : action === 'cancel' ? 'cancelled' : 'rejected';
            break;
          case 'offer':
            requireStatus('requested');
            if (c.remedy !== 'exchange') conflict('A refund is already requested.');
            c.status = 'offer';
            break;
          case 'accept':
          case 'decline':
            requireStatus('offer');
            if (action === 'accept') {
              c.remedy = 'refund';
              delete c.replacement;
              assign(c, { ...l, extra: l.extra + c.extra }, c.units, policy);
            }
            c.status = 'requested';
            break;
          case 'approve': {
            requireStatus('requested');
            if (input.quantity > c.requested) throw fail(400, 'Approve up to the requested quantity.');
            if (input.returnless && !problemReasons.includes(c.reason))
              throw fail(400, 'Returnless resolution requires a product issue.');
            c.returnless = input.returnless || c.reason === 'missing';
            assign(c, { ...l, extra: l.extra + c.extra }, input.quantity, policy);
            if (c.remedy === 'exchange') {
              if (!c.replacement) conflict('No matching replacement. Offer a refund for buyer approval.');
              c.reserved = { ...c.replacement, quantity: c.units };
              if (
                !c.reserved.sizeId &&
                !(await Product.exists({
                  _id: item.productId,
                  storeId: order.storeId,
                  hidden: { $ne: true },
                  'variants.0': { $exists: false },
                  basePrice: l.inventoryPrice,
                }))
              )
                conflict('The product changed. Offer a refund for buyer approval.');
              await move(order.storeId, c.reserved, -1, undo);
            } else await checkBalance(order, c);
            Object.assign(event, { quantity: c.units, amount: c.net, returnless: c.returnless });
            c.status = 'approved';
            if (c.returnless) advance(order, c);
            break;
          }
          case 'ship':
          case 'dispatch':
            requireStatus(action === 'ship' ? 'approved' : 'replacement');
            c.status = action === 'ship' ? 'transit' : 'dispatched';
            event.shipment = { courier: input.courier, number: input.number, url: input.url };
            break;
          case 'deliver':
            requireStatus('dispatched');
            c.status = 'exchanged';
            break;
          case 'receive': {
            requireStatus('approved', 'transit');
            const term = order.returnTerms?.lines.find((t) => t.lineId === c.lineId);
            if (input.restock) {
              if (
                !term?.sizeId ||
                !item.size ||
                !item.color ||
                ['damaged', 'defective', 'wrong', 'missing'].includes(c.reason)
              )
                throw fail(400, 'Only resellable, matching items with tracked stock can be restocked.');
              await move(order.storeId, { ...item.toObject(), quantity: c.units, sizeId: term.sizeId }, 1, undo);
            }
            c.receivedAt = new Date();
            event.restock = input.restock;
            advance(order, c);
            break;
          }
          case 'refund': {
            requireStatus('refund');
            const simulation = order.paymentMethod === 'simulation';
            if ((!simulation && order.paymentMethod !== 'cod') || simulation !== (input.method === 'Simulation'))
              conflict('Online payments require provider confirmation.');
            await checkBalance(order, c);
            c.paid = c.net;
            c.status = 'refunded';
            Object.assign(event, { amount: c.paid, method: input.method, reference: '••••' + input.last4 });
            break;
          }
          case 'track':
            requireStatus('refund', 'partial', 'failed', 'waiting');
            if (!order.paymentId || !['razorpay_test', 'razorpay'].includes(order.paymentMethod))
              conflict('Online payment required.');
            if (
              cases.some((x) =>
                x.history.some((h) => h.provider === input.reference || h.tracked === input.reference),
              )
            )
              conflict('Reference already recorded.');
            c.reference = input.reference;
            c.status = 'waiting';
            event.reference = '••••' + input.reference.slice(-4);
            event.tracked = input.reference;
            // A verified webhook can arrive before the merchant records its reference.
            {
              const verified = await Ledger.findOne({
                ...ledgerScope(order),
                kind: 'refund',
                reference: input.reference,
              }).select('+returnCaseId');
              if (verified) {
                if (verified.returnCaseId && verified.returnCaseId !== c.id)
                  conflict('Refund belongs to a different request.');
                if (!(await allowedRefund(order, c, verified.reference, verified.amount)))
                  conflict('Review the original refund and amount.');
                c.paid += verified.amount;
                c.status = c.paid === c.net ? 'refunded' : 'partial';
                Object.assign(event, {
                  action: 'confirmed',
                  role: 'provider',
                  provider: input.reference,
                  amount: verified.amount,
                });
                await Incident.updateOne(
                  { key: 'return:' + order.storeId + ':' + input.reference },
                  { $set: { status: 'resolved' } },
                );
              }
            }
            break;
        }
      }
      if (photos.length) {
        if (c.photos.length + photos.length > 5) throw fail(400, 'Attach up to five photos per request.');
        for (const data of photos) {
          const photo = await Evidence.create({ storeId: order.storeId, orderId: order._id, caseId: c.id, data });
          if (undo) undo.push(() => Evidence.deleteOne({ _id: photo.id, storeId: order.storeId, caseId: c.id }));
          c.photos.push(photo.id);
        }
        event.photos = photos.length;
      }
      record(c, event);
      await save(order, scope, c);
    }),
  );
}

async function allowedRefund(order, c, id, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > c.net - c.paid) return false;
  const entries = await Ledger.find(ledgerScope(order));
  const capture = entries.find((e) => e.kind === 'capture');
  const refunds = entries.filter((e) => e.kind === 'refund');
  return (
    !!capture &&
    capture.amount === paise(order.totalAmount) &&
    refunds.reduce((sum, e) => sum + e.amount, 0) <= capture.amount &&
    refunds.some((e) => e.reference === id && e.amount === amount)
  );
}

// Only called after merchant authentication and independent provider verification.
export async function reconcileRefund(scope, refund) {
  const result = await serial(scope.storeId, () =>
    atomic(async () => {
      const order = await Order.findOne(scope).select(select);
      if (!order) return false;
      const rows = order.returnCases || [];
      const existing = rows
        .flatMap((c) => c.history)
        .find((e) => e.provider === refund.id && e.action === 'confirmed');
      if (existing) return existing.amount === refund.amount;
      const matches = rows.filter(
        (c) => refund.notes?.returnCaseId === c.id || c.history.some((h) => h.tracked === refund.id),
      );
      if (matches.length !== 1) return false;
      const c = matches[0];
      if (refund.notes?.returnCaseId && refund.notes.returnCaseId !== c.id) return false;
      if (
        !['refund', 'partial', 'waiting', 'failed'].includes(c.status) ||
        c.remedy !== 'refund' ||
        !Number.isSafeInteger(refund.amount) ||
        refund.amount < 1 ||
        refund.amount > c.net - c.paid
      )
        return false;
      const event = {
        role: 'provider',
        reference: '••••' + refund.id.slice(-4),
        provider: refund.id,
        amount: refund.amount,
      };
      if (refund.status === 'failed') {
        if (c.history.some((e) => e.provider === refund.id)) return true;
        event.action = 'failed';
        c.status = 'failed';
      } else {
        if (!(await allowedRefund(order, c, refund.id, refund.amount))) return false;
        c.paid += refund.amount;
        c.status = c.paid === c.net ? 'refunded' : 'partial';
        event.action = 'confirmed';
      }
      record(c, event);
      await save(order, scope, c);
      return true;
    }),
  );
  if (result)
    await Incident.updateOne(
      { key: 'return:' + scope.storeId + ':' + refund.id },
      { $set: { status: 'resolved' } },
    );
  else await incident('return:' + scope.storeId + ':' + refund.id, 'refund-review', refund.id, scope.storeId);
}
