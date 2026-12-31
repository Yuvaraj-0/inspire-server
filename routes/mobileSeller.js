import { Router } from 'express';
import sellerPush from './sellerPush.js';
import Order from '../models/Order.js';
import { alerts } from '../services/orderAlerts.js';

const router = Router();
const validId = id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.use('/push', sellerPush);

async function waitForOrder(res, storeId, cursor) {
  const key = String(storeId);
  if (alerts.listenerCount(key) >= 20) return;
  let wake;
  const pending = new Promise(resolve => { wake = resolve; });
  const timer = setTimeout(wake, 22000);
  // Subscribe first, so a commit between the cursor check and waiting can't be missed.
  alerts.once(key, wake);
  res.once('close', wake);
  try {
    const latest = await Order.findOne({ storeId }).sort({ createdAt: -1, _id: -1 }).select('_id');
    if (cursor === (latest?.id || 'none') && !res.destroyed) await pending;
  } finally {
    clearTimeout(timer);
    alerts.off(key, wake);
    res.off('close', wake);
  }
}

router.get('/alerts', async (req, res) => {
  const storeId = req.store._id;
  const { after } = req.query;
  if (after !== undefined) {
    if (after !== 'none' && !validId(after)) return res.status(400).json({ error: 'Invalid order cursor' });
    await waitForOrder(res, storeId, after);
    if (res.destroyed) return;
  }
  const [orders, unread] = await Promise.all([
    Order.find({ storeId }).sort({ createdAt: -1, _id: -1 }).limit(15)
      .select('createdAt totalAmount paymentMethod +testPayment +sellerUnread').lean(),
    Order.countDocuments({ storeId, sellerUnread: true }),
  ]);
  res.json({ unread, orders: orders.map(row => ({
    id: String(row._id), createdAt: row.createdAt, amount: row.totalAmount,
    unread: Boolean(row.sellerUnread), test: Boolean(row.testPayment || ['simulation', 'razorpay_test'].includes(row.paymentMethod)),
  })) });
});

router.put('/alerts/read', async (req, res) => {
  const { ids, through } = req.body || {};
  const storeId = req.store._id;
  let scope;
  if (validId(through)) {
    const latest = await Order.findOne({ _id: through, storeId }).select('createdAt');
    if (!latest) return res.status(404).json({ error: 'Order not found' });
    scope = { $or: [{ createdAt: { $lt: latest.createdAt } }, { createdAt: latest.createdAt, _id: { $lte: latest._id } }] };
  } else if (Array.isArray(ids) && ids.length && ids.length <= 15 && ids.every(validId)) {
    scope = { _id: { $in: ids } };
  } else return res.status(400).json({ error: 'Choose orders to mark as read' });
  await Order.updateMany({ storeId, sellerUnread: true, ...scope },
    { $unset: { sellerUnread: 1 } }, { timestamps: false });
  res.json({ ok: true });
});

export default router;
