import mongoose from 'mongoose';
import { z } from 'zod';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Customer from '../models/Customer.js';
import Subscription from '../models/Subscription.js';
import { planFor, fail } from '../middleware/tenant.js';
import { Audit, Incident, Ledger, Ticket, Notice, Controls } from './models.js';
import { canMail } from '../services/mail.js';
import { backupState } from '../services/operations.js';
import { ready, billingConfig } from '../services/platformBilling.js';
import { aiEnabled } from '../premium/ai.js';
import { audit } from './access.js';
const id = z.string().regex(/^[a-f0-9]{24}$/);
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) throw fail(400, 'Check the submitted fields');
  return result.data;
}
const query = z
  .object({
    q: z.string().trim().max(80).default(''),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    sort: z.enum(['newest', 'oldest']).default('newest'),
    store: id.optional(),
    user: id.optional(),
    status: z.string().max(32).optional(),
    from: z.string().date().optional(),
    to: z.string().date().optional(),
  })
  .strict();
function config() {
  return {
    users: [User, 'email role suspended platformRole verifiedAt', 'email'],
    customers: [Customer, 'name storeId userId', 'name'],
    staff: [User, 'email platformRole suspended', 'email platformRole'],
    stores: [Store, 'name slug ownerId isActive +grantPlan +grantUntil', 'name slug'],
    orders: [
      Order,
      'storeId userId paymentMethod paymentStatus status totalAmount checkoutType items.name items.quantity items.size items.color items.price shipping.courierName shipping.trackingNumber',
      'paymentMethod status checkoutType',
      'status',
    ],
    products: [Product, 'storeId name category basePrice variants.sizes.stock +hidden', 'name category'],
    subscriptions: [
      Subscription,
      'userId status plan requestedTier currentPeriodEnd razorpaySubId',
      'plan status razorpaySubId',
      'status',
    ],
    payments: [
      Ledger,
      'at mode storeId userId kind source amount payment reference plan',
      'kind source payment reference plan',
      'kind',
    ],
    reviews: [
      mongoose.models.Review,
      'storeId productId title comment rating moderationStatus platformHidden',
      'title comment moderationStatus',
      'moderationStatus',
    ],
    tickets: [Ticket, 'storeId subject status priority assignee thread', 'subject status priority', 'status'],
    announcements: [Notice, 'body audience storeId starts ends disabled', 'body audience'],
    operations: [Incident, 'kind storeId reference attempts status', 'kind reference status', 'status'],
    audit: [
      Audit,
      'actor role requestId action target outcome reason change storeId',
      'action target requestId role outcome',
      'outcome',
    ],
  };
}
function mask(value) {
  return value.slice(0, 1) + '•••@' + value.split('@').pop();
}
export async function listing(req, res) {
  const section = req.params.section,
    [Model, fields, search, status] = config()[section] || [];
  if (!Model) throw fail(404, 'Page not found');
  const { q, page, sort, store, user, status: filter, from, to } = parse(query, req.query);
  const where = {};
  if (section === 'staff') where.platformRole = { $exists: true };
  if (store && fields.includes('storeId')) where.storeId = store;
  if (user && fields.includes('userId')) where.userId = user;
  if (from || to)
    where[section === 'payments' ? 'at' : 'createdAt'] = {
      ...(from && { $gte: new Date(from + 'T00:00:00+05:30') }),
      ...(to && { $lt: new Date(+new Date(to + 'T00:00:00+05:30') + 86400000) }),
    };
  if (filter) {
    if (status) where[status] = filter;
    else if (section === 'stores') where.isActive = filter === 'active';
    else if (section === 'users') where.suspended = filter === 'suspended' ? true : { $ne: true };
    else if (section === 'products' && filter === 'low') where['variants.sizes.stock'] = { $lte: 5 };
  }
  if (q) {
    const pattern = new RegExp(RegExp.escape(q), 'i');
    where.$or = search.split(' ').map((k) => ({ [k]: pattern }));
    if (id.safeParse(q).success)
      where.$or.push(
        { _id: q },
        ...['ownerId', 'userId', 'storeId', 'actor'].filter((k) => fields.includes(k)).map((k) => ({ [k]: q })),
      );
  }
  const dir = sort === 'oldest' ? 1 : -1;
  const [docs, count] = await Promise.all([
    Model.find(where)
      .select(fields + ' createdAt')
      .sort({ createdAt: dir, _id: dir })
      .skip((page - 1) * 15)
      .limit(15)
      .maxTimeMS(5000)
      .lean(),
    Model.countDocuments(where).maxTimeMS(5000),
  ]);
  const stores = await Store.find({
    $or: [
      { _id: { $in: docs.map((x) => x.storeId).filter(Boolean) } },
      { ownerId: { $in: docs.map((x) => x.userId).filter(Boolean) } },
    ],
  })
    .select('name slug ownerId')
    .lean();
  const rows = await Promise.all(
    docs.map(async (doc) => {
      const { _id, createdAt, ...r } = doc;
      if (r.email) r.email = mask(r.email);
      if (section === 'users' || section === 'staff') {
        r.status = r.suspended ? 'Suspended' : 'Active';
        r.access = r.platformRole || r.role;
        delete r.suspended;
        delete r.platformRole;
        delete r.role;
      }
      if (section === 'stores') {
        const [effective, products, orders, domain] = await Promise.all([
          planFor(r.ownerId),
          Product.countDocuments({ storeId: _id }),
          Order.countDocuments({ storeId: _id }),
          mongoose.models.StoreDomain.findOne({ storeId: _id }).select('host verified').lean(),
        ]);
        r.status = r.isActive ? 'Active' : 'Suspended';
        r.plan = effective.plan;
        r.planName = effective.planName;
        r.planSource = effective.status;
        if (effective.status === 'manual') {
          r.automaticPlan = effective.automaticPlan;
          r.automaticStatus = effective.automaticStatus;
        }
        r.usage = products + ' / ' + (effective.limit ?? 'Unlimited');
        r.orders = orders;
        r.domain = domain?.host || null;
        delete r.isActive;
      }
      if (section === 'products') {
        const sizes = r.variants.flatMap((v) => v.sizes);
        r.stock = sizes.length ? sizes.reduce((n, s) => n + s.stock, 0) : 'Untracked';
        r.status = r.hidden ? 'Hidden' : 'Visible';
        delete r.variants;
        delete r.hidden;
      }
      if (section === 'orders') {
        r.buyer = r.userId ? 'Registered' : 'Guest';
        r.items = r.items
          .map((i) => [i.name, i.color, i.size, '×', i.quantity].filter(Boolean).join(' '))
          .join('\n');
        r.shipment = [r.shipping?.courierName, r.shipping?.trackingNumber].filter(Boolean).join(' · ');
        delete r.shipping;
      }
      if (section === 'users') {
        const owned = await Store.findOne({ ownerId: _id }).select('name slug');
        if (owned) r.sellerStore = owned.name + ' · /s/' + owned.slug;
      }
      if (section === 'tickets') {
        r.history = r.thread.map((t) => (t.internal ? 'Private note' : 'Reply') + ' · ' + t.body).join('\n');
        delete r.thread;
      }
      if (section === 'customers') r.name = r.name ? r.name[0] + '•••' : 'Customer';
      if (section === 'customers') r.orders = await Order.countDocuments({ storeId: r.storeId, userId: r.userId });
      if (section === 'subscriptions') r.renewal = r.currentPeriodEnd;
      const store = stores.find((s) =>
        r.storeId ? String(s._id) === String(r.storeId) : String(s.ownerId) === String(r.userId),
      );
      return { id: String(_id), ...r, ...(store && { store: store.name }), createdAt };
    }),
  );
  await audit(req, 'list.' + section, 'success', { storeId: store });
  const meta = section === 'operations' ? await operations() : undefined;
  res.json({ rows, count, page, meta });
}
async function operations() {
  const e = process.env;
  const main = await Controls.findById('main').lean();
  return {
    maintenance: !!main?.maintenance,
    database: mongoose.connection.readyState === 1 ? 'Connected' : 'Offline',
    billing: ready() ? billingConfig().mode : 'Disabled',
    backupSignal: await backupState(),
    lastJobCheck: main?.lastCheck || 'Awaiting first check',
    jobs: !main?.lastCheck ? 'Starting' : Date.now() - main.lastCheck.getTime() > 180000 ? 'Overdue' : 'Running',
    uploads: e.NODE_ENV === 'development' && e.IMAGE_STORAGE === 'local' ? 'Local' : e.CLOUDINARY_CLOUD_NAME && e.CLOUDINARY_API_KEY && e.CLOUDINARY_SECRET ? 'Configured' : 'Disabled',
    google: e.GOOGLE_OAUTH_CLIENT_SECRET ? 'Configured' : 'Disabled',
    email: canMail() ? 'Configured' : 'Disabled',
    ai: aiEnabled() ? 'Configured' : 'Disabled',
    openIssues: await Incident.countDocuments({ status: 'open' }),
  };
}
