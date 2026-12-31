import {cleanDesigns} from './designs.js';
import {releaseDesigns} from './inventory.js';
import { randomBytes, createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { checkOperations } from './operations.js';
import { renewPartners } from '../premium/razorpayPartner.js';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Order from '../models/Order.js';
import { mail } from './mail.js';
import { planFor } from '../middleware/tenant.js';
import { preferences } from '../premium/core.js';
import { incident } from '../platform/ledger.js';
import { completed, recoveryEnabled, reminderText } from '../premium/customers.js';
import { processBroadcasts } from '../premium/broadcasts.js';
import { verifyPendingDomains } from '../premium/identity.js';
import { settleCoupon } from '../premium/coupons.js';
const hash = (s) => createHash('sha256').update(s).digest('hex');
export async function optOut(code) {
  if (typeof code !== 'string' || !/^[a-f0-9]{48}$/.test(code)) return;
  await mongoose.models.Recovery.updateOne(
    { optOut: hash(code) },
    {
      $set: { consent: false, state: 'unsubscribed', items: [], value: 0 },
      $unset: { token: 1, optOut: 1, message: 1 },
    },
  );
}
async function sendReminder(row) {
  const { Recovery } = mongoose.models;
  const waiting = { _id: row.id, last: row.last, consent: true, state: 'waiting', demo: { $ne: true } };
  const defer = (until = Date.now() + 3600000) =>
    Recovery.updateOne(waiting, { $set: { checkAfter: new Date(until) } });
  const store = await Store.findOne({ _id: row.storeId, isActive: true });
  if (!store || !(await planFor(store.ownerId)).features.premiumTools ||
      !(await User.exists({ _id: store.ownerId, suspended: { $ne: true } }))) return defer();
  const prefs = await preferences.findOne({ storeId: row.storeId });
  const due = +row.last + (prefs?.delay ?? 60) * 60000;
  if (due > Date.now()) return defer(due);
  const user = await User.findOne({
    _id: row.customerId,
    verifiedAt: { $type: 'date' },
    suspended: { $ne: true },
  });
  if (!user) return defer();
  const order = await Order.findOne({
    storeId: row.storeId,
    userId: row.customerId,
    createdAt: { $gte: row.last },
  });
  if (order) return completed(row.storeId, row.customerId, order);
  const token = randomBytes(24).toString('hex'),
    opt = randomBytes(24).toString('hex');
  const claimed = await Recovery.findOneAndUpdate(
    waiting,
    { $set: { state: 'sending', token, optOut: hash(opt), expires: new Date(Date.now() + 86400000) } },
  );
  if (!claimed) return;
  const url = process.env.PUBLIC_STOREFRONT_URL || process.env.CLIENT_BASE_URL;
  const guard = { _id: row.id, consent: true, token, state: 'sending' };
  if (!(await Recovery.exists(guard))) return;
  try {
    await mail(
      user.email,
      'Your saved cart at ' + store.name.replace(/[\r\n]/g, ' '),
      reminderText(store, row, prefs) +
        '\n\nSign in to restore your cart within 24 hours.\n' +
        url +
        '/s/' +
        store.slug +
        '/cart?resume=' +
        token +
        '\nStop reminders\n' +
        url +
        '/account-access#unsubscribe=' +
        opt,
      hash(row.id + ':' + row.last.toISOString()),
    );
    await Recovery.updateOne(guard, { $set: { state: 'sent' } });
  } catch {
    await Recovery.updateOne(guard, { $set: { state: 'delivery-review' } });
    await incident('mail:' + row.id, 'mail-delivery', row.id, row.storeId);
  }
}
export async function maintain() {
  const { StorePayment, Recovery } = mongoose.models;
  const expired = await StorePayment.find({ state: 'pending', expires: { $lte: new Date() } }).limit(100);
  for (const row of expired) {
    const result = await StorePayment.updateOne({ _id: row.id, state: 'pending' },
      { $set: { state: 'expired' }, $unset: { 'snapshot.deliveryPin': 1 } });
    if(result.modifiedCount)await releaseDesigns(row);
    if (result.modifiedCount) await settleCoupon(row.storeId, row.snapshot.couponId, row.request, false);
  }
  for (const row of await StorePayment.find({
    state: { $in: ['creating', 'confirming'] },
    updatedAt: { $lte: new Date(Date.now() - 900000) },
  }).limit(30))
    await incident('stuck:' + row.id, 'payment-review', row.id, row.storeId);
  if (recoveryEnabled()) {
    for (const row of await Recovery.find({
      state: 'waiting',
      consent: true,
      demo: { $ne: true },
      $or: [{ checkAfter: null }, { checkAfter: { $lte: new Date() } }],
      last: { $lte: new Date(Date.now() - 600000) },
    })
      .sort({ last: 1 })
      .limit(50))
      await sendReminder(row);
  }
  await cleanDesigns();
  await processBroadcasts();
  await verifyPendingDomains();
}
export function background() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (['production', 'staging'].includes(process.env.NODE_ENV)) await checkOperations();
      await maintain();
      await renewPartners();
    } catch {
      console.error('Background maintenance failed');
    } finally {
      running = false;
    }
  }, 60000);
  timer.unref();
}
