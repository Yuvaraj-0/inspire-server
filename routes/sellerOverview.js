import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { planFor } from '../middleware/tenant.js';

export async function sellerOverview(req, res) {
  const scope = { storeId: req.store._id };
  const [productCount, orderCount, recentOrders, { plan, limit, planName }] = await Promise.all([
    Product.countDocuments(scope),
    Order.countDocuments(scope),
    Order.find(scope).select('createdAt totalAmount status').sort({ createdAt: -1, _id: -1 }).limit(5),
    planFor(req.store.ownerId),
  ]);
  res.json({ productCount, orderCount, recentOrders, plan, planName, limit });
}
