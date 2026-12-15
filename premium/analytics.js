import { z } from 'zod';
import { read, scope } from './core.js';
import { fail } from '../middleware/tenant.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { Wish } from './wishlist.js';
const ist = 19800000,
  day = 86400000;
export const dateKey = (d) => new Date(+d + ist).toISOString().slice(0, 10);
function change(map, label, value) {
  map.set(label, (map.get(label) || 0) + value);
}
const series = (map, unit = 1) =>
  Array.from(map, ([name, v]) => ({ name, value: v / unit })).sort((a, b) => b.value - a.value);
const money = (n) => Math.round((n || 0) * 100);
export function period(query) {
  const today = dateKey(Date.now());
  const input = read(
    z
      .object({
        from: z
          .string()
          .date()
          .default(dateKey(Date.now() - 29 * day)),
        to: z.string().date().default(today),
      })
      .strict(),
    query,
  );
  const from = Date.parse(input.from) - ist,
    to = Date.parse(input.to) - ist + day;
  if (to <= from || to - from > day * 730) throw fail(400, 'Choose a range of up to two years');
  return { from, to };
}
export async function analytics(req, range) {
  const { from, to } = range;
  const key = scope(req);
  const [orders, products, wishes] = await Promise.all([
    Order.find({ ...key, createdAt: { $gte: new Date(2 * from - to), $lt: new Date(to) } })
      .select('createdAt userId totalAmount status items paymentStatus paymentId paymentMethod discount +testPayment')
      .lean(),
    Product.find(key).select('name category variants').lean(),
    Wish.countDocuments({ ...key, createdAt: { $gte: new Date(from), $lt: new Date(to) } }),
  ]);
  const categories = new Map(products.map((p) => [String(p._id), p.category]));
  const sales = new Map(),
    months = new Map(),
    trends = new Map(),
    methods = new Map(),
    coupons = new Map(),
    buyers = new Map(),
    byCategory = new Map(),
    items = new Map();
  let gross = 0,
    revenue = 0,
    cancelled = 0,
    count = 0,
    savings = 0,
    previous = 0,
    previousRevenue = 0,
    tests = 0;
  for (let t = from; t < to; t += day) {
    sales.set(dateKey(t), 0);
    trends.set(dateKey(t), 0);
    months.set(dateKey(t).slice(0, 7), 0);
  }
  for (const o of orders) {
    const test = o.testPayment || ['simulation', 'razorpay_test'].includes(o.paymentMethod);
    if (test) {
      if (o.createdAt >= from) tests++;
      continue;
    }
    if (o.status === 'cancelled') {
      if (o.createdAt >= from) cancelled++;
      continue;
    }
    const discount = money(o.discount?.amount),
      amount = money(o.totalAmount);
    const paid = o.paymentStatus === 'paid' || o.paymentId || o.status === 'paid' ? amount : 0;
    if (o.createdAt < from) {
      previous += amount + discount;
      previousRevenue += paid;
      continue;
    }
    gross += amount + discount;
    revenue += paid;
    count++;
    savings += discount;
    const date = dateKey(o.createdAt);
    change(sales, date, amount + discount);
    change(months, date.slice(0, 7), paid);
    change(trends, date, 1);
    change(methods, o.paymentMethod || 'Other', 1);
    if (o.discount) change(coupons, o.discount.code, discount);
    if (o.userId) change(buyers, String(o.userId), 1);
    for (const line of o.items) {
      const id = String(line.productId);
      const item = items.get(id) || { id, name: line.name, units: 0, sum: 0, days: {} };
      item.units += line.quantity;
      item.sum += money(line.price) * line.quantity;
      item.days[date] = (item.days[date] || 0) + line.quantity;
      items.set(id, item);
      change(byCategory, categories.get(id) || 'Uncategorized', line.quantity);
    }
  }
  const stock = products
    .filter((p) => p.variants.some((v) => v.sizes.some((s) => s.stock < 5)))
    .map((p) => p.name);
  const slow = products.filter((p) => !items.has(String(p._id))).map((p) => p.name);
  const daily = (m) => series(m, 100).sort((a, b) => a.name.localeCompare(b.name));
  return {
    gross: gross / 100,
    previous: previous / 100,
    previousRevenue: previousRevenue / 100,
    paid: revenue / 100,
    count,
    cancelled,
    tests,
    average: count ? Math.round((gross - savings) / count) / 100 : 0,
    savings: savings / 100,
    wishes,
    customers: buyers.size,
    repeat: [...buyers.values()].filter((n) => n > 1).length,
    products: [...items.values()]
      .sort((a, b) => b.units - a.units)
      .map(({ sum, ...p }) => ({ ...p, value: sum / 100 })),
    low: stock,
    slow,
    daily: daily(sales),
    monthly: daily(months),
    trend: Array.from(trends, ([name, value]) => ({ name, value })),
    categories: series(byCategory),
    methods: series(methods),
    coupons: series(coupons, 100),
  };
}
export function reports(seller) {
  seller.get('/analytics', async (req, res) => res.json(await analytics(req, period(req.query))));
}
