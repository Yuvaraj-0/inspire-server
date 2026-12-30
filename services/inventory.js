import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { orderCommitted } from './orderAlerts.js';
import { fail } from '../middleware/tenant.js';
import { Coupon, settleCoupon } from '../premium/coupons.js';
import { Incident } from '../platform/models.js';

mongoose.set('transactionAsyncLocalStorage', true);
const queues = new Map();
// Standalone previews serialize checkouts per store. Production requires a replica set.
export async function serial(store, fn) {
  const key = String(store);
  const before = queues.get(key) || Promise.resolve();
  const work = before.catch(() => {}).then(fn);
  queues.set(key, work);
  try {
    return await work;
  } finally {
    if (queues.get(key) === work) queues.delete(key);
  }
}
export function transactions() {
  return ['ReplicaSetWithPrimary', 'Sharded'].includes(
    mongoose.connection.getClient().topology?.description?.type,
  );
}
async function atomic(fn) {
  if (transactions()) return mongoose.connection.transaction(() => fn(null));
  if (['production', 'staging'].includes(process.env.NODE_ENV)) throw fail(503, 'Order storage is not ready');
  const undo = [];
  try {
    return await fn(undo);
  } catch (e) {
    for (const restore of undo.reverse()) await restore();
    throw e;
  }
}
async function move(storeId, item, direction, undo) {
  if (!item.size || !item.color) return;
  const { productId, color, size, quantity, price } = item;
  const product = await Product.findOne({
    _id: productId,
    storeId,
    ...(direction < 0 ? { hidden: { $ne: true } } : {}),
  });
  const vi = product?.variants.findIndex((v) => v.color === color && v.sizes.some((s) => s.size === size)) ?? -1;
  const si = vi < 0 ? -1 : product.variants[vi].sizes.findIndex((s) => s.size === size);
  if (si < 0) throw fail(409, 'Variant changed. Review inventory.');
  const variant = product.variants[vi].sizes[si];
  if (direction < 0 && (variant.stock < quantity || variant.price !== price))
    throw fail(409, 'Price or stock changed. Review the cart.');
  const field = 'variants.' + vi + '.sizes.' + si + '.stock';
  const result = await Product.updateOne(
    { _id: productId, storeId, __v: product.__v ?? null, [field]: variant.stock },
    { $inc: { [field]: direction * quantity, __v: 1 } },
  );
  if (!result.modifiedCount) throw fail(409, 'Stock changed. Retry checkout.');
  if (undo) undo.push(() => move(storeId, item, -direction, null));
}
export async function persistOrder(fields, couponId, claim) {
  const key = fields.checkoutRequestId
    ? { checkoutRequestId: fields.checkoutRequestId, storeId: fields.storeId }
    : { _id: fields._id, storeId: fields.storeId };
  const run = () =>
    atomic(async (undo) => {
      const previous = await Order.findOne(key).select('+requestHash +guestTrackingKey');
      if (previous) {
        if (
          previous.paymentMethod !== fields.paymentMethod ||
          previous.requestHash !== fields.requestHash ||
          String(previous.userId) !== String(fields.userId) ||
          previous.paymentId !== fields.paymentId
        )
          throw fail(409, 'Checkout already completed');
        return { order: previous, created: false };
      }
      for (const item of fields.items) await move(fields.storeId, item, -1, undo);
      const order = await new Order({
        ...fields,
        ...(fields.checkoutType === 'guest' && !fields.userId && { guestTrackingKey: randomBytes(24).toString('hex') }),
        stockApplied: true,
        sellerUnread: true,
        couponId,
        couponClaim: couponId ? claim : undefined,
      }).save();
      if (undo) undo.push(() => Order.deleteOne({ _id: order.id, storeId: fields.storeId }));
      await settleCoupon(fields.storeId, couponId, claim, true);
      return { order, created: true };
    });
  try {
    const result = await run();
    if (result.created) orderCommitted(result.order);
    return result;
  } catch (e) {
    if (e.code === 11000 && (await Order.exists(key))) return run();
    if (fields.paymentId)
      await Incident.updateOne(
        { key: 'capture:' + fields.storeId + ':' + fields.paymentId },
        { $set: { kind: 'capture-review', status: 'open', storeId: fields.storeId, reference: fields.paymentId } },
        { upsert: true },
      );
    throw e;
  }
}
export function cancelOrder(scope, update) {
  return serial(scope.storeId, () =>
    atomic(async (undo) => {
      const order = await Order.findOne(scope).select('+stockApplied +couponClaim +couponId');
      if (!order) return null;
      if (order.stockApplied) {
        for (const item of order.items) await move(order.storeId, item, 1, undo);
        if (order.couponId)
          await Coupon.updateOne(
            { _id: order.couponId, storeId: order.storeId, 'claims.key': order.couponClaim },
            { $pull: { claims: { key: order.couponClaim } }, $inc: { __v: 1 } },
          );
      }
      update.$unset = { stockApplied: 1, firstDiscount: 1 };
      const saved = await Order.findOneAndUpdate(scope, update, {
        returnDocument: 'after',
        runValidators: true,
      }).populate('userId', 'email role');
      if (!saved) throw fail(409, 'Order changed');
      return saved;
    }),
  );
}
