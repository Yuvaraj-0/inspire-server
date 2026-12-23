import {cancelOrder} from '../services/inventory.js';
import { z } from 'zod';
import { Router } from 'express';
import Order from '../models/Order.js';
import { protect, adminOnly } from '../middleware/auth.js';
import { fail, legacyStore } from '../middleware/tenant.js';

const populateUser = query => query.populate('userId', 'email role');

const text = max => z.string().trim().max(max).regex(/^[^<>\x00-\x1f]*$/);
const shippingFields = z.object({
  courierName: text(120), trackingNumber: text(120), customerNote: text(500),
  estimatedDeliveryDate: z.union([z.literal(''),z.string().date()]),
  trackingUrl: text(2048).refine(value => {
    if (!value) return true;
    if (!/^https:\/\//i.test(value) || /[\\\s]/.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.port && url.hostname.includes('.');
  }),
}).partial().strict();

const stages = ['pending','paid','processing','shipped','out_for_delivery','delivered','cancelled'];

export async function changeStatus(scope,status,actor,shipment) {
    if(!stages.includes(status))throw fail(400,'Choose a valid status');
    const current = await populateUser(Order.findOne(scope));
    if (!current) throw fail(404,'Order not found');
    if (shipment && !['pending','paid','processing'].includes(current.status)) {
      throw fail(409,'This order has already shipped or closed. Refresh before continuing.');
    }
    if (current.status === status) return current;
    // Keep forward skips for sellers that dispatch directly. Payment is verified separately.
    if (status === 'paid' || ['cancelled','delivered'].includes(current.status)
      || stages.indexOf(status) <= stages.indexOf(current.status)) {
      throw fail(409,'This fulfillment change is not allowed');
    }
    const changedAt = new Date();
    const fields = { status };
    if (current.status === 'paid') fields.paymentStatus = 'paid';
    if (status === 'shipped') {
      fields['shipping.shippedAt'] = changedAt;
      for (const [key,value] of Object.entries(shipment || {})) fields['shipping.'+key] = value;
    }
    if (status === 'delivered') fields['shipping.deliveredAt'] = changedAt;
    if(status==='cancelled')return cancelOrder({...scope,status:current.status},{$set:fields,$push:{statusHistory:{status,changedAt,changedBy:actor}}});
    const order = await populateUser(Order.findOneAndUpdate({ ...scope, status: current.status }, {
      $set: fields, $push: { statusHistory: { status, changedAt, changedBy: actor } },
    }, { returnDocument:'after', runValidators:true }));
    if (!order) throw fail(409,'Order changed. Refresh before continuing.');
    return order;
}

export function orderRoutes({ sellerDetails = false } = {}) {
  const router = Router();
  router.get('/', async (req, res) => {
    res.json(await populateUser(Order.find({ storeId: req.store._id }).sort({ createdAt: -1 })));
  });
  router.get('/:id', async (req, res) => {
    const query = Order.findOne({ _id: req.params.id, storeId: req.store._id });
    if (sellerDetails) query.select('+deliveryPin');
    const order = await populateUser(query);
    if (!order) throw fail(404, 'Order not found');
    res.set('Cache-Control', 'private, no-store').json(order);
  });
  router.put('/:id/status', async (req, res) => {
    const { status } = req.body || {};
    if (!Order.schema.path('status').enumValues.includes(status) || Object.keys(req.body).some(k => k !== 'status')) {
      throw fail(400, 'Supply only a valid order status');
    }
    const scope = { _id: req.params.id, storeId: req.store._id };
    res.json(await changeStatus(scope,status,req.user._id));
  });
  // The dispatch action writes tracking details and the status event in one conditional update.
  if (sellerDetails) router.put('/:id/ship', async (req,res) => {
    const shipment = shippingFields.safeParse(req.body);
    if (!shipment.success) throw fail(400,'Check shipment details and use a valid HTTPS tracking URL');
    if (!shipment.data.courierName || !shipment.data.trackingNumber)
      throw fail(400,'Enter the courier name and tracking number on your receipt.');
    const scope = { _id: req.params.id, storeId: req.store._id };
    res.json(await changeStatus(scope, 'shipped', req.user._id, shipment.data));
  });
  router.put('/:id/shipping', async (req,res) => {
    const result = shippingFields.safeParse(req.body);
    if (!result.success || !Object.keys(result.data).length) throw fail(400,'Check shipment details and use a valid HTTPS tracking URL');
    const fields = Object.fromEntries(Object.entries(result.data).map(([key,value]) => ['shipping.'+key,value]));
    const order = await populateUser(Order.findOneAndUpdate(
      { _id:req.params.id, storeId:req.store._id }, { $set:fields }, { returnDocument:'after', runValidators:true }
    ));
    if (!order) throw fail(404,'Order not found');
    res.json(order);
  });
  return router;
}

const router = Router();
router.use(protect);
router.get('/my-orders', legacyStore, async (req, res) => {
  res.json(await Order.find({ storeId: req.store._id, userId: req.user._id }).sort({ createdAt: -1 }));
});
router.use(adminOnly, legacyStore, orderRoutes());
export default router;
