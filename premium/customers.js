import {canMail} from '../services/mail.js';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { model, scope, own, oid, found, read, preference, preferences, text } from './core.js';
import { protect } from '../middleware/auth.js';
import { developmentPlansEnabled, fail, planFor } from '../middleware/tenant.js';
import Order from '../models/Order.js';
import { checkoutQuote } from '../services/storeCheckout.js';
import { combineLines } from './lines.js';
const Recovery = model(
  'Recovery',
  {
    customerId: oid,
    consent: Boolean,
    cart: String,
    items: Array,
    value: Number,
    last: Date,
    checkAfter: Date,
    demo: Boolean,
    state: String,
    token: String,
    optOut:String,
    expires: Date,
    order: oid,
    message: String,
  },
  [{ customerId: 1 }],
);
Recovery.schema.index({state:1,updatedAt:1});
Recovery.schema.index({state:1,consent:1,last:1});
Recovery.schema.index({ state: 1, consent: 1, checkAfter: 1, last: 1 });
Recovery.schema.index({optOut:1},{sparse:true});
export async function completed(storeId, userId, order) {
  if (!userId) return;
  await Recovery.updateOne(
    {
      storeId,
      customerId: userId,
      state: { $in: ['waiting', 'previewed','sent','sending', 'restored'] },
      last: { $lte: order.createdAt },
    },
    { $set: { state: 'recovered', order: order._id }, $unset: { token: 1, message: 1 } },
  );
}
export async function unsubscribe(req, res) {
  await Recovery.updateOne(own(req), {
    $set: { consent: false, state: 'unsubscribed', items: [], value: 0 },
    $unset: { token: 1, message: 1 },
  });
  res.json({ ok: true });
}
export const recoveryEnabled = () => !developmentPlansEnabled() && canMail() && process.env.RECOVERY_EMAIL_ENABLED === 'true';
export function reminderText(store, row, prefs) {
  const lines = row.items.slice(0, 10).map(i => i.name + ' × ' + i.quantity);
  if (row.items.length > 10) lines.push('and ' + (row.items.length - 10) + ' more');
  return store.name + ' · Your cart is waiting.\n' + lines.join('\n') +
    (prefs?.incentive ? '\nTry ' + prefs.incentive + ' at checkout.' : '') +
    (prefs?.footer ? '\n' + prefs.footer : '');
}
export function customers(shop, seller) {
  shop.get('/recovery', protect, async (req, res) =>
    res.json({ preview:developmentPlansEnabled(), delivery:recoveryEnabled(), verified: !!req.user.verifiedAt,
      consent: !!(await Recovery.findOne({ ...own(req), demo: developmentPlansEnabled() ? true : { $ne: true } }))?.consent }),
  );
  shop.put('/recovery', protect, async (req, res) => {
    if (!developmentPlansEnabled() && !recoveryEnabled()) throw fail(503, 'Email reminders unavailable');
    const { consent, items, activity, cart } = read(
      z
        .object({
          cart: z.string().uuid().optional(),
          activity: z.literal(true).optional(),
          consent: z.literal(true),
          items: z.array(z.unknown()).max(250),
        })
        .strict(),
      req.body,
    );
    const quote = items.length ? await checkoutQuote(combineLines(items), req.store.id,req) : null;
    const current = await Recovery.findOne({ ...own(req), demo: developmentPlansEnabled() ? true : { $ne: true } });
    if (activity && (!current?.consent || (current.state === 'recovered' && !quote)))
      return res.json({ ok: true });
    if (activity && current.state === 'recovered' && cart === current.cart) return res.json({ ok: true });
    if (
      current?.consent &&
      current.state !== 'recovered' &&
      JSON.stringify(current.items) === JSON.stringify(quote?.items || [])
    )
      return res.json({ ok: true });
    const filter = activity ? { ...own(req), consent: true, updatedAt: current.updatedAt } : own(req);
    await Recovery.updateOne(
      filter,
      {
        $set: {
          consent,
          demo: developmentPlansEnabled(),
          cart,
          items: quote?.items || [],
          value: quote?.totalAmount || 0,
          last: new Date(),
          state: quote ? 'waiting' : 'empty',
        },
        $unset: { order: 1, token: 1, message: 1, checkAfter: 1 },
      },
      { upsert: !activity },
    );
    res.json({ ok: true });
  });
  shop.post('/restore', protect, async (req, res) => {
    const { token } = read(z.object({ token: text(64).length(48) }), req.body);
    const row = found(
      await Recovery.findOne({
        ...own(req),
        token,
        consent: true,
        expires: { $gt: new Date() },
        state: {$in:['previewed','sent']},
      }),
    );
    const q = await checkoutQuote(combineLines(row.items), req.store.id,req);
    found(
      await Recovery.findOneAndUpdate(
        { ...own(req), token, state: {$in:['previewed','sent']}, consent: true },
        { $set: { state: 'restored' }, $unset: { token: 1 } },
      ),
    );
    res.json({items:q.items,totalAmount:q.totalAmount,quoteId:q.quoteId});
  });
  seller.get('/recovery', async (req, res) => {
    const p = await preferences.findOne(scope(req));
    const demo = developmentPlansEnabled();
    const rows = await Recovery.find({ ...scope(req), demo: demo ? true : { $ne: true }, consent: true, state: { $ne: 'empty' } })
      .select('items value last state order expires message' + (demo ? ' token' : ''))
      .sort({ last: -1 });
    res.json({ demo, delivery: recoveryEnabled(), delay: p?.delay ?? 60, incentive: p?.incentive || '', rows });
  });
  seller.put('/recovery', async (req, res) => {
    await preference(
      req,
      read(
        z
          .object({
            delay: z
              .number()
              .int()
              .min(developmentPlansEnabled() ? 0 : 10)
              .max(43200),
            incentive: text(40).regex(/^[A-Za-z0-9_-]*$/),
          })
          .strict(),
        req.body,
      ),
    );
    await Recovery.updateMany({ ...scope(req), state: 'waiting' }, { $unset: { checkAfter: 1 } });
    res.json({ ok: true });
  });
  seller.post('/recovery/preview', async (req, res) => {
    if (!developmentPlansEnabled()) throw fail(403, 'Email delivery disabled');
    const p = await preferences.findOne(scope(req));
    const rows = await Recovery.find({
      ...scope(req),
      demo: true,
      consent: true,
      state: 'waiting',
      last: { $lte: new Date(Date.now() - (p?.delay ?? 60) * 60000) },
    });
    let created = 0;
    for (const row of rows) {
      const order = await Order.findOne({ ...scope(req), userId: row.customerId, createdAt: { $gte: row.last } });
      if (order) {
        await completed(req.store.id, row.customerId, order);
        continue;
      }
      if (!(await planFor(req.store.ownerId)).features.premiumTools) break;
      const message = reminderText(req.store, row, p);
      const result = await Recovery.updateOne(
        { ...scope(req), _id: row.id, last: row.last, consent: true, state: 'waiting' },
        {
          $set: {
            state: 'previewed',
            message,
            token: randomBytes(24).toString('hex'),
            expires: new Date(Date.now() + 86400000),
          },
        },
      );
      created += result.modifiedCount;
    }
    res.json({ created });
  });
  seller.get('/customers', async (req, res) => {
    const [orders, consents] = await Promise.all([
      Order.find(scope(req))
        .select('userId customer name address.name address.phone1 totalAmount createdAt status paymentMethod')
        .sort({ createdAt: -1 })
        .lean(),
      Recovery.distinct('customerId', { ...scope(req), consent: true }),
    ]);
    const consent = new Set(consents.map(String));
    const people = new Map();
    for (const o of orders) {
      // Delivery email alone is not proof two guest purchases belong to one person.
      const key = String(o.userId || o._id);
      const c = people.get(key) || {
        name: o.customer?.name || o.address?.name || 'Guest',
        email: o.customer?.email,
        phone: o.customer?.phone || o.address?.phone1,
        last: o.createdAt,
        member: !!o.userId,
        consent: consent.has(key),
        value: 0,
        purchases: 0,
        orders: [],
      };
      const test = ['simulation', 'razorpay_test'].includes(o.paymentMethod);
      if (!test && o.status !== 'cancelled') {
        c.value += Math.round(o.totalAmount * 100);
        c.purchases++;
      }
      c.orders.push({ id: o._id, date: o.createdAt, total: o.totalAmount, status: o.status, test });
      people.set(key, c);
    }
    res.json(
      [...people.values()].map((c) => ({
        ...c,
        value: c.value / 100,
        inactive: Date.now() - c.last > 90 * 86400000,
      })),
    );
  });
}
