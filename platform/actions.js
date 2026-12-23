import mongoose from 'mongoose';
import { z } from 'zod';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Subscription from '../models/Subscription.js';
import { catalog } from '../models/BillingCatalog.js';
import { Controls, Ticket, Notice, Incident } from './models.js';
import { fail } from '../middleware/tenant.js';
import { parse } from './records.js';
import { audit, deny } from './access.js';
import { billingProvider as getRazorpay } from '../services/platformBilling.js';
import { reconcile } from '../services/billing.js';
import { transactions } from '../services/inventory.js';
import { changeStatus } from '../routes/orders.js';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const text = z.string().trim().min(1).max(1200);
const schema = z
  .object({
    action: z.string().regex(/^[a-z-]{2,25}$/),
    target: z.union([objectId, z.literal('platform')]),
    confirm: z.string(),
    reason: z.string().trim().min(5).max(240),
    value: z.string().max(1200).optional(),
    until: z.string().datetime().optional(),
    starts: z.string().datetime().optional(),
    scope: z.string().max(24).optional(),
  })
  .strict();
async function applyChange(Model, condition, patch) {
  const result = await Model.updateOne(condition, patch, { runValidators: true });
  if (!result.matchedCount) throw fail(409, 'Record unavailable or changed. Refresh before continuing.');
}
const account = ['suspend', 'restore', 'sign-out', 'role', 'recover'];
const ticket = ['reply', 'note', 'resolve', 'reopen', 'priority', 'assign'];
const stores = ['pause-store', 'resume-store', 'grant', 'revoke-grant', 'transfer', 'change-plan'];
function requireDate(until) {
  if (!until || Date.parse(until) <= Date.now() || Date.parse(until) > Date.now() + 366 * 86400000)
    throw fail(400, 'Select an end time within one year');
  return new Date(until);
}
async function change(req, data, entry) {
  const { target, action, value, scope, until, starts } = data;
  if (target === 'platform' && !['announce', 'maintenance'].includes(action)) throw fail(400, 'Choose a record');
  const filter = { _id: target };
  if (account.includes(action)) {
    if (target === req.user.id) throw fail(409, 'The platform owner is protected');
    const condition = { ...filter, platformRole: { $ne: 'owner' } };
    if (action === 'recover') {
      const u = await User.findOne(condition);
      if (!u || u.platformRole || u.suspended) throw fail(409, 'Use operator recovery for staff');
      const { sendChallenge } = await import('../services/mail.js');
      return sendChallenge(u, 'reset');
    }
    const patch = { $inc: { sessionVersion: 1 }, $unset: { accountChallenge: 1, challengeUntil: 1 } };
    if (action === 'role') {
      const role = parse(z.enum(['support', 'finance', 'analyst', 'none']), value);
      if (role === 'none') patch.$unset.platformRole = 1;
      else patch.$set = { platformRole: role };
      Object.assign(patch.$unset, { platformFactor: 1, recoveryCodes: 1, factorStep: 1 });
    } else if (action !== 'sign-out') patch.$set = { suspended: action === 'suspend' };
    return applyChange(User, condition, patch);
  }
  if (stores.includes(action)) {
    entry.storeId = target;
    if (action === 'change-plan') {
      const plan = value;
      if (plan !== 'automatic' && !(await catalog()).items.some(p => p.id === plan && p.listed))
        throw fail(400, 'Choose a listed plan or automatic access');
      // A confirmation for a previous owner must not change a transferred store.
      const ownerId = parse(objectId, scope);
      const previous = await Store.findOneAndUpdate(
        { ...filter, ownerId },
        plan === 'automatic' ? { $unset: { manualPlan: 1 } } : { $set: { manualPlan: plan } },
        { runValidators: true, returnDocument: 'before' },
      ).select('manualPlan');
      if (!previous) throw fail(409, 'Store or seller changed. Refresh before continuing.');
      entry.change = (previous.manualPlan || 'automatic') + ' → ' + plan;
      return;
    }
    if (action === 'transfer') {
      const newUser = parse(objectId, value);
      const store = await Store.findOne({ ...filter, legacy: { $ne: true }, isActive: false });
      if (
        !store ||
        !(await User.exists({ _id: newUser, suspended: { $ne: true } })) ||
        (await Store.exists({ ownerId: newUser })) ||
        (await Subscription.exists({
          userId: { $in: [store.ownerId, newUser] },
          status: { $nin: ['inactive', 'completed', 'expired', 'cancelled'] },
        })) ||
        (await mongoose.models.StorePayment.exists({
          storeId: target,
          state: { $in: ['creating', 'pending', 'confirming'] },
        }))
      )
        throw fail(
          409,
          'Pause a non-legacy store, resolve payments and choose an active account without a store or subscription',
        );
      if (await mongoose.models.StoreDomain.exists({ storeId: target }))
        throw fail(409, 'Disconnect the store domain before transferring ownership');
      if (process.env.STORE_LIVE_MERCHANTS?.includes(target) || process.env.STORE_TEST_MERCHANTS?.includes(target) ||
          await mongoose.models.RazorpayMerchant.exists({ storeId: target }) ||
          await mongoose.models.RazorpayAuthorization.exists({ storeId: target, expires: { $gt: new Date() } }))
        throw fail(409, 'Disconnect the existing merchant first');
      return applyChange(
        Store,
        { ...filter, isActive: false, ownerId: store.ownerId },
        { $set: { ownerId: newUser }, $unset: { developmentPlan: 1, grantPlan: 1, grantUntil: 1, manualPlan: 1 } },
      );
    }
    if (action === 'grant')
      return applyChange(Store, filter, {
        $set: { grantPlan: parse(z.enum(['basic', 'premium']), value), grantUntil: requireDate(until) },
      });
    if (action === 'revoke-grant') return applyChange(Store, filter, { $unset: { grantPlan: 1, grantUntil: 1 } });
    return applyChange(Store, filter, { $set: { isActive: action === 'resume-store' } });
  }
  if (ticket.includes(action)) {
    const patch = {};
    if (['reply', 'note'].includes(action))
      patch.$push = {
        thread: { by: req.user._id, internal: action === 'note', body: parse(text, value), at: new Date() },
      };
    else if (action === 'priority') patch.priority = parse(z.enum(['low', 'normal', 'urgent']), value);
    else if (action === 'assign') {
      if (
        !(await User.exists({
          _id: parse(objectId, value),
          platformRole: { $in: ['support', 'owner'] },
          suspended: { $ne: true },
        }))
      )
        throw fail(400, 'Choose active support staff');
      patch.assignee = value;
    } else patch.status = action === 'resolve' ? 'resolved' : 'open';
    const t = await Ticket.findById(target);
    if (!t) throw fail(404, 'Ticket missing');
    entry.storeId = t.storeId;
    return applyChange(Ticket, filter, patch);
  }
  if (action === 'announce') {
    const ends = requireDate(until),
      start = starts ? new Date(starts) : new Date();
    if (start >= ends) throw fail(400, 'Choose an end after the start');
    await Notice.create({
      body: parse(text, value),
      starts: start,
      ends,
      audience: parse(z.enum(['all', 'sellers', 'customers']), scope),
      storeId: target === 'platform' ? undefined : target,
    });
    return;
  }
  if (action === 'withdraw') return applyChange(Notice, filter, { $set: { disabled: true } });
  if (action === 'maintenance') {
    await Controls.updateOne(
      { _id: 'main' },
      { $set: { maintenance: parse(z.enum(['on', 'off']), value) === 'on' } },
      { upsert: true },
    );
    return;
  }
  if (action === 'retry') {
    const issue = await Incident.findOne({ ...filter, status: 'open', kind: 'subscription-sync' });
    if (!issue) throw fail(409, 'Review this incident manually');
    if (!(await reconcile(issue.reference))) throw fail(409, 'Unable to reconcile subscription');
    return applyChange(Incident, filter, { $set: { status: 'resolved' }, $inc: { attempts: 1 } });
  }
  if (action === 'cancel-subscription') {
    const sub = await Subscription.findOne({ ...filter, status: 'active' });
    if (!sub?.razorpaySubId) throw fail(409, 'No active provider subscription');
    const result = await getRazorpay().subscriptions.cancel(sub.razorpaySubId, true);
    if (result.id !== sub.razorpaySubId) throw fail(502, 'Cancellation unconfirmed');
    await reconcile(result.id);
    return;
  }
  if (action === 'fulfillment') {
    const order = await Order.findById(target);
    if (!order) throw fail(404, 'Order not found');
    entry.storeId = order.storeId;
    await changeStatus({ _id: target, storeId: order.storeId }, value, req.user._id);
    return;
  }
  if (['hide', 'show', 'hide-review', 'restore-review'].includes(action)) {
    const review = action.endsWith('review'),
      Model = review ? mongoose.models.Review : Product;
    const doc = await Model.findById(target).select('storeId');
    if (!doc) throw fail(404, 'Record unavailable');
    entry.storeId = doc.storeId;
    return applyChange(
      Model,
      { ...filter, storeId: doc.storeId },
      { $set: { [review ? 'platformHidden' : 'hidden']: action.startsWith('hide') } },
    );
  }
  throw fail(400, 'Unknown platform action');
}
export async function mutate(req, res) {
  const data = parse(schema, req.body),
    { action, target, value, reason } = data;
  if (req.user.platformRole !== 'owner' && !(req.user.platformRole === 'support' && ticket.includes(action)))
    return deny(req);
  if (data.confirm !== target) throw fail(400, 'Confirm the exact record ID');
  const entry = {
    reason,
    target,
    change: ['reply', 'note', 'announce'].includes(action)
      ? 'content redacted'
      : String(value || action).slice(0, 60),
  };
  await audit(req, action, 'requested', entry);
  try {
    const apply = async () => {
      if (
        !(await User.exists({
          _id: req.user._id,
          platformRole: req.user.platformRole,
          sessionVersion: req.user.sessionVersion,
          suspended: { $ne: true },
        }))
      )
        throw fail(403, 'Access changed');
      await change(req, data, entry);
      await audit(req, action, 'success', entry);
    };
    // Never retry provider calls inside a database transaction. Fulfillment manages its own stock transaction.
    if (transactions() && !['recover', 'fulfillment', 'cancel-subscription', 'retry'].includes(action))
      await mongoose.connection.transaction(apply);
    else await apply();
  } catch (err) {
    await audit(req, action, 'failed', entry);
    if (err.code === 11000) throw fail(409, 'Account already owns a store');
    throw err;
  }
  res.json({ ok: true });
}
