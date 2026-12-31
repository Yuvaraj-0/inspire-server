import {Design} from '../models/Personalization.js';
import {changed,expiry} from './designs.js';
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
export async function atomic(fn) {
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
export async function move(storeId, item, direction, undo) {
  if (!item.size || !item.color) return;
  const { productId, color, size, quantity } = item;
  const price=item.variantPrice??item.price;
  const product = await Product.findOne({
    _id: productId,
    storeId,
    ...(direction < 0 ? { hidden: { $ne: true } } : {}),
  });
  const vi = product?.variants.findIndex((v) => v.color === color && v.sizes.some((s) => s.size === size)) ?? -1;
  const si = vi < 0 ? -1 : product.variants[vi].sizes.findIndex((s) => s.size === size);
  if (si < 0) throw fail(409, 'Variant changed. Review inventory.');
  const variant = product.variants[vi].sizes[si];
  if (item.sizeId && item.sizeId!==variant.id) throw fail(409,'Variant changed. Review inventory.');
  if (direction < 0 && (variant.stock < quantity || variant.price !== price))
    throw fail(409, 'Price or stock changed. Review the cart.');
  const field = 'variants.' + vi + '.sizes.' + si + '.stock';
  const result = await Product.updateOne(
    { _id: productId, storeId, __v: product.__v ?? null, [field]: variant.stock },
    { $inc: { [field]: direction * quantity, __v: 1 } },
  );
  if (!result.modifiedCount) throw fail(409, 'Stock changed. Retry checkout.');
  if (undo) undo.push(() => move(storeId, {...(item.toObject?.()??item),price:variant.price,variantPrice:variant.price}, -direction, null));
}
async function bindDesign(storeId,item,undo,claim,order,buyer=order?.userId){
  const held=!!order&&!!order.paymentId;
  const before={_id:item.designId,storeId,buyer:buyer??null,productId:item.productId,revision:item.designRevision,
    ready:true,...(held?{state:'held',claim}:{state:'draft',expires:{$gt:new Date()}})};
  const after=order?{state:'ordered',orderId:order._id,lineId:item._id,stage:'received',history:[{stage:'received',at:new Date()}]}:
    {state:'held',claim};
  const saved=await Design.findOneAndUpdate(before,{$set:after},{returnDocument:'after'});
  if(!saved)throw changed();
  if(undo)undo.push(()=>Design.updateOne({_id:item.designId,storeId,...(order?{orderId:order._id}:{claim})},
    {$set:{state:held?'held':'draft'},$unset:{orderId:1,lineId:1,stage:1,history:1,...(!held&&{claim:1})}}));
  if(!held){
    const product=await Product.exists({_id:item.productId,storeId,hidden:{$ne:true},'personalization.version':saved.config.version,
      ...(!item.size&&{basePrice:item.variantPrice})});
    if(!product)throw changed();
    item.sizeId=saved.sizeId;
  }
}
// For a mixed personalized payment, reserve all units before the provider sees the order.
export async function holdDesigns(row){
  const items=row.snapshot.items;
  if(!items.some(i=>i.designId))return;
  await atomic(async undo=>{
    for(const item of items){
      if(item.designId)await bindDesign(row.storeId,item,undo,row.request,null,row.buyer);
      await move(row.storeId,item,-1,undo);
    }
  });
}
export async function releaseDesigns(row){
  if(!row.snapshot.items.some(i=>i.designId))return;
  await atomic(async undo=>{
    const filter={storeId:row.storeId,claim:row.request,state:'held'};
    const held=await Design.find(filter);
    if(!held.length)return;
    const ids=held.map(d=>d._id);
    if((await Design.updateMany({...filter,_id:{$in:ids}},{$set:{state:'draft',expires:expiry()},$unset:{claim:1}})).modifiedCount!==held.length)
      throw changed();
    if(undo)undo.push(()=>Design.updateMany({_id:{$in:ids},storeId:row.storeId,state:'draft'},{$set:{state:'held',claim:row.request}}));
    for(const item of row.snapshot.items)await move(row.storeId,item,1,undo);
  });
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

      const order = new Order({
        ...fields,
        ...(fields.checkoutType === 'guest' && !fields.userId && { guestTrackingKey: randomBytes(24).toString('hex') }),
        stockApplied: true,
        sellerUnread: true,
        couponId,
        couponClaim: couponId ? claim : undefined,
      });
      const reserved=!!fields.paymentId&&order.items.some(i=>i.designId);
      for(const item of order.items){
        if(item.designId)await bindDesign(fields.storeId,item,undo,fields.checkoutRequestId,order);
        if(!reserved)await move(fields.storeId,item,-1,undo);
      }
      // Bind the trusted checkout snapshot to permanent line identities before the first write.
      if (order.returnTerms) order.items.forEach((line,i)=>{order.returnTerms.lines[i].lineId=line.id});
      await order.save();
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
