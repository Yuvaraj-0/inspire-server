import { z } from 'zod';
import { Ledger, Ticket, Audit } from './models.js';
import { audit } from './access.js';
import { parse } from './records.js';
import { fail } from '../middleware/tenant.js';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Customer from '../models/Customer.js';
import Order from '../models/Order.js';
import Subscription from '../models/Subscription.js';

const day = 86400000;
function range(input) {
  const q = parse(
    z
      .object({
        from: z.string().date(),
        to: z.string().date(),
        interval: z.enum(['day', 'month', 'year']).default('day'),
      })
      .strict(),
    input,
  );
  const start = new Date(q.from + 'T00:00:00+05:30'),
    end = new Date(+new Date(q.to + 'T00:00:00+05:30') + day);
  if (end <= start || end - start > day * (q.interval === 'day' ? 366 : 3660))
    throw fail(400, 'Select a valid range up to one year daily or ten years grouped');
  return { start, end, interval: q.interval };
}
const money = { $toLong: { $round: [{ $multiply: ['$totalAmount', 100] }, 0] } };
const sumWhen = (expr, field = 1) => ({ $sum: { $cond: [expr, field, 0] } });
const eq = (field, value) => ({ $eq: ['$' + field, value] });
const bucket = (date, unit) => ({
  $dateToString: {
    date: '$' + date,
    format: { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }[unit],
    timezone: 'Asia/Kolkata',
  },
});
const sum = (rows, k) => rows.reduce((n, row) => n + (row[k] || 0), 0);
async function trend(start, end, interval) {
  const dates = { $gte: start, $lt: end };
  const [income, sales, accounts] = await Promise.all([
    Ledger.aggregate([
      { $match: { mode: 'live', at: dates } },
      {
        $group: {
          _id: bucket('at', interval),
          gross: sumWhen({ $and: [eq('source', 'platform'), eq('kind', 'capture')] }, '$amount'),
          refunds: sumWhen({ $and: [eq('source', 'platform'), eq('kind', 'refund')] }, '$amount'),
          failed: sumWhen(eq('kind', 'failed')),
          merchant: sumWhen({ $and: [eq('source', 'merchant'), eq('kind', 'capture')] }, '$amount'),
          merchantRefunds: sumWhen({ $and: [eq('source', 'merchant'), eq('kind', 'refund')] }, '$amount'),
        },
      },
    ]).option({ maxTimeMS: 6000 }),
    Order.aggregate([
      {
        $match: {
          createdAt: dates,
          paymentMethod: { $nin: ['simulation', 'razorpay_test'] },
          testPayment: { $ne: true },
        },
      },
      {
        $group: {
          _id: bucket('createdAt', interval),
          orders: { $sum: 1 },
          cod: sumWhen(eq('paymentMethod', 'cod'), money),
          delivered: sumWhen({ $and: [eq('paymentMethod', 'cod'), eq('status', 'delivered')] }, money),
          cancelled: sumWhen(eq('status', 'cancelled')),
        },
      },
    ]),
    User.aggregate([
      { $match: { createdAt: dates } },
      { $group: { _id: bucket('createdAt', interval), registrations: { $sum: 1 } } },
    ]),
  ]);
  const merged = new Map();
  for (let t = +start; t < end; t += day) {
    const date = new Date(t + 19800000).toISOString().slice(0, { day: 10, month: 7, year: 4 }[interval]);
    merged.set(date, {
      date,
      gross: 0,
      refunds: 0,
      merchant: 0,
      merchantRefunds: 0,
      failed: 0,
      orders: 0,
      cod: 0,
      delivered: 0,
      cancelled: 0,
      registrations: 0,
    });
  }
  for (const { _id, ...row } of [...income, ...sales, ...accounts]) Object.assign(merged.get(_id), row);
  return [...merged.values()].map((r) => ({ ...r, net: r.gross - r.refunds }));
}
export async function recurring(now = new Date()) {
  // Only a recorded, verified charge for this exact billing period establishes MRR.
  const rows = await Subscription.aggregate([
    {
      $match: {
        status: 'active',
        currentPeriodEnd: { $gt: now },
        razorpaySubId: { $type: 'string' },
        $or: [{ plan: 'basic' }, { plan: 'premium', verifiedPremium: true, requestedTier: 'premium' },
          { plan: { $nin: ['free', 'basic', 'premium'] }, verifiedPlan: true, providerPlanId: { $type: 'string' }, $expr: { $eq: ['$plan', '$requestedTier'] } }],
      },
    },
    {
      $lookup: {
        from: Ledger.collection.name,
        localField: 'razorpaySubId',
        foreignField: 'subscription',
        let: { end: '$currentPeriodEnd', tier: '$plan', owner: '$userId' },
        pipeline: [
          {
            $match: {
              source: 'platform',
              kind: 'capture',
              mode: 'live',
              at: { $lte: now },
              $expr: {
                $and: [
                  { $eq: ['$periodEnd', '$$end'] },
                  { $eq: ['$plan', '$$tier'] },
                  { $eq: ['$userId', '$$owner'] },
                ],
              },
            },
          },
          { $sort: { at: -1 } },
          { $limit: 1 },
        ],
        as: 'charges',
      },
    },
    { $unwind: '$charges' },
    { $group: { _id: '$plan', count: { $sum: 1 }, mrr: { $sum: '$charges.amount' } } },
  ]);
  const mrr = sum(rows, 'mrr');
  return { mrr, arr: mrr * 12, paid: sum(rows, 'count'), mix: rows };
}
// Compare observed paid coverage at each boundary. Never infer coverage before the first recorded period.
async function cohort(start, end) {
  const through = new Date(Math.min(Date.now(), end.getTime() - 1));
  if (through < start) return { retention: null, churn: null, cohortSize: 0 };
  const [stats] = await Ledger.aggregate([
    {
      $match: {
        kind: 'capture',
        mode: 'live',
        source: 'platform',
        userId: { $exists: true },
        at: { $lte: through },
        periodEnd: { $gt: start },
      },
    },
    {
      $group: {
        _id: '$userId',
        opening: { $max: { $cond: [{ $lt: ['$at', start] }, 1, 0] } },
        closing: { $max: { $cond: [{ $gt: ['$periodEnd', through] }, 1, 0] } },
      },
    },
    { $match: { opening: 1 } },
    { $group: { _id: null, base: { $sum: 1 }, kept: { $sum: '$closing' } } },
  ]).option({ maxTimeMS: 6000 });
  return stats
    ? { retention: stats.kept / stats.base, churn: (stats.base - stats.kept) / stats.base, cohortSize: stats.base }
    : { retention: null, churn: null, cohortSize: 0 };
}
export function csv(rows) {
  const cell = (value) => {
    let s = String(value ?? '');
    if (typeof value === 'string' && /^[\s]*[=+@-]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  const names = Object.keys(rows[0]);
  return [names, ...rows.map((r) => names.map((k) => r[k]))].map((r) => r.map(cell).join(',')).join('\r\n');
}
export async function exportReport(req, res) {
  const { start, end, interval } = range(req.query);
  const rows = await trend(start, end, interval);
  await audit(req, 'export.revenue', 'success', { change: interval });
  res.attachment('inspire-paise.csv').type('text/csv').send(csv(rows));
}
export async function report(req, res) {
  const { start, end, interval } = range(req.query);
  const owner = req.user.platformRole === 'owner';
  const [series, previous, active, users, stores, paused, customers, tickets, first, top, activity, coverage] =
    await Promise.all([
      trend(start, end, interval),
      trend(new Date(+start - (end - start)), start, interval),
      recurring(),
      User.countDocuments(),
      Store.countDocuments({ isActive: true }),
      Store.countDocuments({ isActive: false }),
      Customer.aggregate([{ $group: { _id: '$userId' } }, { $count: 'n' }]),
      Ticket.countDocuments({ status: 'open' }),
      Ledger.findOne({ mode: 'live', source: 'platform', kind: 'capture' }).sort({ at: 1 }).select('at'),
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: start, $lt: end },
            status: { $ne: 'cancelled' },
            paymentMethod: { $nin: ['simulation', 'razorpay_test'] },
            testPayment: { $ne: true },
          },
        },
        { $group: { _id: '$storeId', volume: { $sum: money }, orders: { $sum: 1 } } },
        { $sort: { volume: -1 } },
        { $limit: 5 },
        { $lookup: { from: 'stores', foreignField: '_id', localField: '_id', as: 'shop' } },
        { $project: { volume: 1, orders: 1, name: { $first: '$shop.name' } } },
      ]),
      owner
        ? Audit.find({ outcome: 'success', action: { $not: /^list\./ } })
            .sort({ createdAt: -1 })
            .limit(5)
            .select('action createdAt')
        : [],
      cohort(start, end),
    ]);
  const summarize = (rows) =>
    Object.fromEntries(
      Object.keys(rows[0])
        .filter((k) => k !== 'date')
        .map((k) => [k, sum(rows, k)]),
    );
  const total = summarize(series);
  await audit(req, 'report', 'success');
  res.json({
    series,
    total,
    previous: summarize(previous),
    ...active,
    ...coverage,
    users,
    stores,
    paused,
    customers: customers[0]?.n || 0,
    tickets,
    first: first?.at || null,
    top,
    activity,
    updated: new Date(),
    refundRate: total.gross ? total.refunds / total.gross : null,
    conversion: stores + paused ? active.paid / (stores + paused) : null,
  });
}
