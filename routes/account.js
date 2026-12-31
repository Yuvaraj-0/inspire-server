import {casesFor} from './returns.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { protect } from '../middleware/auth.js';
import { fail } from '../middleware/tenant.js';
import upload, { supportedImage } from '../middleware/upload.js';
import { uploadWebsiteImage, deleteImage } from '../config/cloudinary.js';
import { delivery } from '../services/storeCheckout.js';
import Customer from '../models/Customer.js';
import User from '../models/User.js';
import Order from '../models/Order.js';
import { preferences as marketingPreferences } from '../premium/audience.js';

const router = Router();
const scope = (req) => ({ userId: req.user._id, storeId: req.store._id });
router.use(protect, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

marketingPreferences(router);
router.use('/orders/:orderId/returns',casesFor('buyer'));

function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) throw fail(400, 'Check the submitted fields and try again');
  return result.data;
}
async function customer(req) {
  return (await Customer.findOne(scope(req))) || new Customer(scope(req));
}
async function save(record) {
  try {
    await record.save();
  } catch (err) {
    if (err.name === 'VersionError' || err.code === 11000)
      throw fail(409, 'Profile changed. Reload before saving again.');
    throw err;
  }
}
function addresses(record) {
  return record.addresses.map((a) => {
    const { _id, ...fields } = a.toObject();
    return { id: String(_id), ...fields };
  });
}
router.get('/profile', async (req, res) => {
  const [record, user] = await Promise.all([
    customer(req),
    User.findById(req.user.id).select('password googleId'),
  ]);
  res.json({
    name: record.name || '',
    phone: record.phone || '',
    avatar: record.avatar || '',
    email: req.user.email,
    since: req.user.createdAt,
    hasPassword: !!user.password,
    google: !!user.googleId,
    addresses: addresses(record),
  });
});
router.put('/profile', async (req, res) => {
  const input = parse(
    z.object({ name: delivery.shape.name, phone: delivery.shape.phone2 }).strict(),
    req.body,
  );
  const record = await customer(req);
  record.set(input);
  await save(record);
  res.json(input);
});

async function changeAvatar(req, res) {
  if (Object.keys(req.body || {}).length) throw fail(400, 'Unexpected profile fields');
  const record = await customer(req);
  const folder = 'avatars/' + req.user.id;
  const previous = record.avatarKey;
  let asset;
  if (req.method === 'POST') {
    if (!supportedImage(req.file)) throw fail(400, 'Use a JPEG, PNG or WebP up to 5 MB');
    try {
      asset = await uploadWebsiteImage(req.file, req.store.id, folder);
    } catch (err) {
      if (err.publicMessage) throw err;
      throw fail(502, 'Photo upload failed. Try again or save without a new photo.');
    }
  }
  record.avatar = asset?.url || '';
  record.avatarKey = asset?.publicId || '';
  try {
    await save(record);
  } catch (err) {
    if (asset) await deleteImage(asset.publicId).catch(() => {});
    throw err;
  }
  if (previous?.startsWith('stores/' + req.store.id + '/' + folder + '/') && previous !== record.avatarKey) {
    await deleteImage(previous).catch(() => {});
  }
  res.json({ avatar: record.avatar });
}
router.post('/avatar', upload.single('image'), changeAvatar);
router.delete('/avatar', changeAvatar);

router.put(
  '/password',
  rateLimit({ windowMs: 900000, limit: 8, message: { error: 'Try again later' } }),
  async (req, res) => {
    const { current, password } = parse(
      z
        .object({
          current: z.string().min(1).max(1024),
          password: z
            .string()
            .min(8)
            .refine((v) => Buffer.byteLength(v) <= 72),
        })
        .strict(),
      req.body,
    );
    const user = await User.findById(req.user.id);
    if (!user.password || !(await user.matchPassword(current)))
      throw fail(400, 'Check your current password');
    user.$where = { password: user.password };
    user.password = password;
    user.sessionVersion+=1;
    user.accountChallenge=undefined;
    await user.save();
    res.json({ changed: true });
  },
);

const address = delivery.omit({ email: true }).extend({
  label: z.enum(['Home', 'Work', 'Other']),
  isDefault: z.boolean(),
});
router.get('/addresses', async (req, res) => res.json(addresses(await customer(req))));
async function changeAddress(req, res) {
  const record = await customer(req);
  const list = record.addresses;
  const row = req.params.id && list.id(req.params.id);
  if (req.params.id && !row) throw fail(404, 'Address not found');
  if (req.method === 'DELETE') row.deleteOne();
  else {
    const data = parse(address, req.body);
    if (data.isDefault)
      list.forEach((item) => {
        item.isDefault = false;
      });
    if (row) row.set(data);
    else list.push(data);
  }
  if (list.length && !list.some((item) => item.isDefault)) list[0].isDefault = true;
  await save(record);
  res.json(addresses(record));
}
router.post('/addresses', changeAddress);
router.put('/addresses/:id', changeAddress);
router.delete('/addresses/:id', changeAddress);

const summary =
  'items discount totalAmount paymentMethod paymentStatus status createdAt updatedAt paymentId razorpayOrderId';
function orderView(order, detail = false) {
  const { _id, items, totalAmount, paymentMethod, status, createdAt, updatedAt, paymentId, razorpayOrderId } =
    order;
  const data = {
    id: String(_id),
    totalAmount,
    ...(order.discount&&{discount:order.discount}),
    status,
    createdAt,
    updatedAt,
    paymentMethod: paymentMethod || (razorpayOrderId ? 'razorpay' : undefined),
    paid:
      order.paymentStatus === 'paid' ||
      !!paymentId ||
      status === 'paid' ||
      order.statusHistory?.some((e) => e.status === 'paid') ||
      false,
    items: items.map(({ _id:lineId, designId, productId, name, color, size, quantity, price, image, lineAmount }) => ({
      ...(detail && { lineId }), ...(designId && {personalized:true}),
      productId,
      name,
      color,
      size,
      quantity,
      price,
      image,
      lineAmount,
    })),
  };
  if (detail) {
    if (order.address) {
      const { name, phone1, phone2, address, landmark, city, state, pincode, deliveryInstructions } =
        order.address;
      data.address = { name, phone1, phone2, address, landmark, city, state, pincode, deliveryInstructions };
    }
    data.email = order.customer?.email;
    if (order.shipping) {
      const {
        courierName,
        trackingNumber,
        trackingUrl,
        estimatedDeliveryDate,
        customerNote,
        shippedAt,
        deliveredAt,
      } = order.shipping;
      data.shipping = {
        courierName,
        trackingNumber,
        trackingUrl,
        estimatedDeliveryDate,
        customerNote,
        shippedAt,
        deliveredAt,
      };
    }
    data.history = (order.statusHistory || []).map(({ status, changedAt }) => ({ status, changedAt }));
  }
  return data;
}
// Bookmark tracking only. A receipt must never transfer ownership of a guest
// order, unlock its address, or authorize returns or personalized downloads.
const guest = { checkoutType: 'guest', userId: null };
const shipment = (o) => ({
  id: String(o._id), trackingOnly: true, status: o.status, createdAt: o.createdAt, updatedAt: o.updatedAt,
});
const card = (o) => o.userId ? orderView(o) : shipment(o);
async function visibleOrders(req) {
  const { savedShipments = [] } = await Customer.findOne(scope(req)).select('savedShipments').lean() || {};
  if (!savedShipments.length) return scope(req);
  return { storeId: req.store._id, $and: [{ $or: [
    { userId: req.user._id }, { ...guest, _id: { $in: savedShipments } },
  ] }] };
}
router.put('/orders/:id/tracking', async (req, res) => {
  const { id } = req.params;
  const { key } = parse(z.object({key:z.string().regex(/^[a-f0-9]{48}$/)}).strict(), req.body);
  if (!/^[a-f0-9]{24}$/.test(id) || !await Order.exists({
    storeId: req.store._id, _id: id, ...guest, guestTrackingKey: key,
  })) throw fail(404, 'Tracking unavailable');
  await Customer.updateOne(scope(req), { $addToSet: { savedShipments: id } }, { upsert: true });
  res.json({ saved: true });
});

const active = { $nin: ['delivered', 'cancelled'] };
router.get('/', async (req, res) => {
  const filter = await visibleOrders(req);
  const [total, open, delivered, recent] = await Promise.all([
    Order.countDocuments(filter),
    Order.countDocuments({ ...filter, status: active }),
    Order.countDocuments({ ...filter, status: 'delivered' }),
    Order.find(filter).sort({ createdAt: -1 }).limit(3).select(summary + ' userId').lean(),
  ]);
  res.json({ total, active: open, delivered, recent: recent.map(card) });
});

router.get('/orders', async (req, res) => {
  const { status, search, from, until, sort, page } = parse(
    z
      .object({
        status: z.enum(['active', 'delivered', 'cancelled']).optional(),
        search: z.string().trim().max(100).optional(),
        from: z.string().datetime().optional(),
        until: z.string().datetime().optional(),
        sort: z.enum(['oldest', 'newest']).optional(),
        page: z.coerce.number().int().min(1).max(100000).default(1),
      })
      .strict(),
    req.query,
  );
  const filter = await visibleOrders(req);
  if (status) filter.status = status === 'active' ? active : status;
  if (from && until) filter.createdAt = { $gte: new Date(from), $lt: new Date(until) };
  if (search) {
    const number = search.replace(/^#/, '');
    filter.$or = [{ userId: req.user._id, 'items.name': new RegExp(search.replace(/[.*+?^$()|[\]\\]/g, '\\$&'), 'i') }];
    if (/^[a-f0-9]{1,24}$/i.test(number))
      filter.$or.push({
        $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: number.toLowerCase() } },
      });
  }
  const direction = sort === 'oldest' ? 1 : -1;
  const orders = await Order.find(filter)
    .select(summary + " userId")
    .sort({ createdAt: direction, _id: direction })
    .skip((page - 1) * 6)
    .limit(7)
    .lean();
  res.json({ orders: orders.slice(0, 6).map(card), more: orders.length > 6 });
});
router.get(['/orders/:id', '/orders/:id/tracking'], async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) throw fail(404, 'Order not found');
  const order = await Order.findOne({ ...scope(req), _id: req.params.id })
    .select(summary + ' address customer.email statusHistory.status statusHistory.changedAt shipping')
    .lean();
  if (!order && req.path.endsWith('/tracking') &&
      await Customer.exists({ ...scope(req), savedShipments: req.params.id })) {
    const row = await Order.findOne({ storeId: req.store._id, _id: req.params.id, ...guest })
      .select('status shipping statusHistory.status statusHistory.changedAt createdAt updatedAt').lean();
    if (row) return res.json({ ...shipment(row), shipping: row.shipping, history: row.statusHistory });
  }
  if (!order) throw fail(404, 'Order not found');
  res.json(orderView(order, true));
});

export default router;
