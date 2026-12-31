import { createHash } from 'node:crypto';
import { z } from 'zod';
import { model, found, scope, record, read, text, id } from './core.js';
import { fail, planFor } from '../middleware/tenant.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { checkoutQuote } from '../services/storeCheckout.js';
const code = text(40)
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{2,40}$/);
const money = z.number().min(0).max(100000000).multipleOf(0.01);
const count = z.number().int().min(0).max(100000);
const schema = z
  .object({
    code,
    type: z.enum(['percent', 'fixed']),
    value: money.positive(),
    minimum: money,
    maximum: money,
    products: z.array(id).max(500),
    categories: z.array(text().toLowerCase()).max(100),
    start: z.string().datetime(),
    end: z.string().datetime(),
    limit: count,
    perCustomer: count,
    first: z.boolean(),
    active: z.boolean(),
  })
  .strict()
  .refine(
    (c) => Date.parse(c.end) > Date.parse(c.start) && (c.type !== 'percent' || c.value <= 100),
    'Check dates and discount',
  );
export const Coupon = model(
  'Coupon',
  {
    code: String,
    type: String,
    value: Number,
    minimum: Number,
    maximum: Number,
    products: [String],
    categories: [String],
    start: Date,
    end: Date,
    limit: Number,
    perCustomer: Number,
    first: Boolean,
    active: Boolean,
    claims: [{ _id: false, key: String, user: String, until: Date }],
  },
  [{ code: 1 }],
);
export function coupons(seller) {
  seller.get('/coupons', async (req, res) =>
    res.json(
      (await Coupon.find(scope(req)).lean()).map(({ claims, ...c }) => ({
        ...c,
        uses: claims.filter((r) => !r.until).length,
      })),
    ),
  );
  async function save(req, res) {
    const patch = read(schema, req.body);
    if (patch.products.length !== (await Product.countDocuments({ ...scope(req), _id: { $in: patch.products } })))
      throw fail(400, 'Check selected products');
    if (req.params.id) found(await Coupon.findOneAndUpdate(record(req), { $set: patch, $inc: { __v: 1 } }));
    else await Coupon.create({ ...scope(req), ...patch });
    res.json({ ok: true });
  }
  seller.post('/coupons', save);
  seller.put('/coupons/:id', save);
}
export function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const cents = (n) => Math.round(n * 100);
// Compare-and-swap protects both limits on standalone MongoDB.
export async function priced(req, lines, key, until) {
  const q = await checkoutQuote(lines, req.store._id,req);
  if (!req.body?.coupon) return q;
  if (!(await planFor(req.store.ownerId)).features.premiumTools) throw fail(403, 'Coupons unavailable');
  const input = read(code, req.body.coupon);
  const user = req.user?.id;
  for (let retry = 0; retry < 8; retry++) {
    const now = new Date();
    const c = await Coupon.findOne({
      ...scope(req),
      code: input,
      active: true,
      start: { $lte: now },
      end: { $gt: now },
    }).lean();
    if (!c) throw fail(400, 'Coupon is inactive or expired');
    if ((c.first || c.perCustomer) && !user) throw fail(401, 'Sign in to use this coupon');
    if (c.first && (await Order.exists({ ...scope(req), userId: req.user._id, status: { $ne: 'cancelled' } })))
      throw fail(400, 'For first orders only');
    const active = c.claims.filter((r) => !r.until || r.until > now);
    const other = active.filter((r) => r.key !== key);
    if (
      (c.limit && other.length >= c.limit) ||
      (c.perCustomer && other.filter((r) => r.user === user).length >= c.perCustomer)
    )
      throw fail(409, 'Coupon limit reached');
    if (cents(q.totalAmount) < cents(c.minimum)) throw fail(400, 'Minimum purchase ₹' + c.minimum);
    const ids = await Product.distinct('_id', {
      ...scope(req),
      _id: { $in: lines.map((i) => i.productId) },
      category: { $in: c.categories },
    });
    const allowed = new Set([...c.products, ...ids.map(String)]);
    for(const line of q.returnTerms.lines) line.eligible=(!c.products.length&&!c.categories.length)||allowed.has(line.productId);
    const sum = q.items
      .filter((i) => (!c.products.length && !c.categories.length) || allowed.has(String(i.productId)))
      .reduce((n, i) => n + cents(i.lineAmount), 0);
    const amount = Math.min(
      sum,
      cents(c.maximum) || sum,
      c.type === 'fixed' ? cents(c.value) : Number((BigInt(sum) * BigInt(cents(c.value)) + 5000n) / 10000n),
    );
    if (!amount) throw fail(400, 'No eligible products for this coupon');
    const discount = { code: c.code, amount: amount / 100, subtotal: q.totalAmount };
    const quoteId = hash([q.quoteId, discount]);
    if (key && req.body.quoteId !== quoteId) throw fail(409, 'Review the new order total');
    if (key && active.length === other.length) {
      const result = await Coupon.updateOne(
        { ...scope(req), _id: c._id, __v: c.__v },
        { $set: { claims: [...active, { key, user, until }] }, $inc: { __v: 1 } },
      );
      if (!result.modifiedCount) continue;
    }
    return {
      ...q,
      quoteId,
      discount,
      totalAmount: (cents(q.totalAmount) - amount) / 100,
      ...(key && { couponId: c._id, first: c.first }),
    };
  }
  throw fail(409, 'Coupon busy. Please retry.');
}
export async function settleCoupon(storeId, couponId, key, commit) {
  if (!couponId) return;
  const filter = { storeId, _id: couponId, 'claims.key': key };
  const result = await Coupon.updateOne(filter, {
    ...(commit ? { $set: { 'claims.$.until': null } } : { $pull: { claims: { key, until: { $ne: null } } } }),
    $inc: { __v: 1 },
  });
  if (commit && !result.matchedCount) throw fail(409, 'Reservation expired. Contact the store for support.');
}
