import { randomBytes, createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { checkOperations } from './operations.js';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Order from '../models/Order.js';
import { canMail, mail } from './mail.js';
import { planFor } from '../middleware/tenant.js';
import { preferences } from '../premium/core.js';
import { incident } from '../platform/ledger.js';
import { completed } from '../premium/customers.js';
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
  const store = await Store.findOne({ _id: row.storeId, isActive: true });
  if (!store || !(await planFor(store.ownerId)).features.premiumTools) return;
  const prefs = await preferences.findOne({ storeId: row.storeId });
  if (+row.last > Date.now() - (prefs?.delay ?? 60) * 60000) return;
  const user = await User.findOne({
    _id: row.customerId,
    verifiedAt: { $type: 'date' },
    suspended: { $ne: true },
  });
  if (!user) return;
  const order = await Order.findOne({
    storeId: row.storeId,
    userId: row.customerId,
    createdAt: { $gte: row.last },
  });
  if (order) return completed(row.storeId, row.customerId, order);
  const token = randomBytes(24).toString('hex'),
    opt = randomBytes(24).toString('hex');
  const claimed = await Recovery.findOneAndUpdate(
    { _id: row.id, last: row.last, consent: true, state: 'waiting' },
    { $set: { state: 'sending', token, optOut: hash(opt), expires: new Date(Date.now() + 86400000) } },
  );
  if (!claimed) return;
  const url = process.env.CLIENT_BASE_URL;
  const guard = { _id: row.id, consent: true, token, state: 'sending' };
  if (!(await Recovery.exists(guard))) return;
  try {
    await mail(
      user.email,
      'Your saved cart at ' + store.name.replace(/[\r\n]/g, ' '),
      'You asked for a reminder. Sign in to view your saved cart.\n' +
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
    const result = await StorePayment.updateOne({ _id: row.id, state: 'pending' }, { $set: { state: 'expired' } });
    if (result.modifiedCount) await settleCoupon(row.storeId, row.snapshot.couponId, row.request, false);
  }
  for (const row of await StorePayment.find({
    state: { $in: ['creating', 'confirming'] },
    updatedAt: { $lte: new Date(Date.now() - 900000) },
  }).limit(30))
    await incident('stuck:' + row.id, 'payment-review', row.id, row.storeId);
  if (canMail() && process.env.RECOVERY_EMAIL_ENABLED === 'true') {
    for (const row of await Recovery.find({
      state: 'waiting',
      consent: true,
      last: { $lte: new Date(Date.now() - 600000) },
    })
      .sort({ last: 1 })
      .limit(50))
      await sendReminder(row);
  }
}
export function background() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (['production', 'staging'].includes(process.env.NODE_ENV)) await checkOperations();
      await maintain();
    } catch {
      console.error('Background maintenance failed');
    } finally {
      running = false;
    }
  }, 60000);
  timer.unref();
}
