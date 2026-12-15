import { Router } from 'express';
import { legacyStore } from '../middleware/tenant.js';
import Product from '../models/Product.js';
import Category from '../models/Category.js';
import Order from '../models/Order.js';

const router = Router();

// GET /analytics — public (dashboard + analytics page)
router.get('/', legacyStore, async (req, res, next) => {
  try {
    const scope = { storeId: req.store._id };
    const [totalProducts, totalCategories, totalOrders, stockAgg, perCategoryAgg] =
      await Promise.all([
        Product.countDocuments(scope),
        Category.countDocuments(),
        Order.countDocuments(scope),
        Product.aggregate([{ $match: scope },{ $group: { _id: null, total: { $sum: '$stock' } } }]),
        Product.aggregate([{ $match: scope },
          { $group: { _id: '$category', count: { $sum: 1 }, stock: { $sum: '$stock' } } },
          { $sort: { _id: 1 } },
        ]),
      ]);

    const totalStock = stockAgg[0]?.total ?? 0;

    const productsPerCategory = perCategoryAgg.map((g) => ({
      category: g._id,
      count: g.count,
    }));

    const stockDistribution = perCategoryAgg.map((g) => ({
      name: g._id,
      value: g.stock,
    }));

    res.json({
      totalProducts,
      totalCategories,
      totalOrders,
      totalStock,
      productsPerCategory,
      stockDistribution,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
