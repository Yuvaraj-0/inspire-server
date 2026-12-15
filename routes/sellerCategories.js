import { Router } from 'express';
import { z } from 'zod';
import Product from '../models/Product.js';
import Store from '../models/Store.js';
import StoreContent, { linkedCategory } from '../models/StoreContent.js';
import { Coupon } from '../premium/coupons.js';
import { Campaign } from '../premium/campaigns.js';
import { fail } from '../middleware/tenant.js';

// The legacy /categories collection is global. Include existing products without a migration.
const router = Router();
const name = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[^<>\x00-\x1f\x7f]+$/)
  .toLowerCase();
const category = z.object({ name }).strict();
const rename = category.extend({ previousName: name });

async function catalog(storeId) {
  const [store, counts] = await Promise.all([
    Store.findById(storeId).select('sellerCategories').lean(),
    Product.aggregate([{ $match: { storeId } }, { $group: { _id: '$category', count: { $sum: 1 } } }]),
  ]);
  if (!store) throw fail(404, 'Store not found');
  const entries = new Map((store.sellerCategories || []).map((label) => [label, 0]));
  for (const row of counts) if (row._id) entries.set(row._id, row.count);
  return { stored: store.sellerCategories, entries };
}

function options(entries) {
  return [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count }));
}

function references(site, value) {
  if (!site) return false;
  const home = site.homepage;
  return (
    home?.featuredCategorySections?.some((section) => section.category === value) ||
    [
      site.hero?.buttonLink,
      site.announcement?.link,
      ...(home?.promotionalBanners || []).map((b) => b.buttonLink),
    ].some((link) => linkedCategory(link) === value)
  );
}

async function checkReferences(storeId, value) {
  const [site, coupon, destinations] = await Promise.all([
    StoreContent.findOne({ storeId }).select('draft published').lean(),
    Coupon.exists({ storeId, categories: value }),
    Campaign.distinct('destination', { storeId }),
  ]);
  if (references(site?.draft, value) || references(site?.published, value))
    throw fail(409, 'Update the links to this category in your website draft and published website first.');
  if (coupon) throw fail(409, 'Remove this category from your coupons first.');
  if (destinations.some((link) => linkedCategory(link) === value))
    throw fail(409, 'Update the campaign linking to this category first.');
}

router.get('/', async (req, res) => {
  res.json(options((await catalog(req.store._id)).entries));
});

async function change(req, res) {
  const input = (req.method === 'PUT' ? rename : category).safeParse(req.body);
  if (!input.success) throw fail(400, 'Enter a category name of 1–150 characters without angle brackets.');
  const storeId = req.store._id;
  const { stored, entries } = await catalog(storeId);
  const before = req.method === 'DELETE' ? input.data.name : input.data.previousName;
  const after = req.method === 'DELETE' ? null : input.data.name;
  const count = entries.get(before) ?? 0;
  if (before && !entries.has(before)) throw fail(404, 'Category not found');
  if (after && entries.has(after)) throw fail(409, 'This category already exists in your store.');
  if (!after && count) throw fail(409, 'Move the products in this category before deleting it.');
  if (before) {
    await checkReferences(storeId, before);
    entries.delete(before);
  }
  if (after) entries.set(after, count);

  // Compare the saved list so simultaneous changes cannot overwrite one another.
  const names = [...entries.keys()];
  const updated = await Store.updateOne(
    { _id: storeId, sellerCategories: stored ?? { $exists: false } },
    { $set: { sellerCategories: names } },
  );
  if (!updated.matchedCount) throw fail(409, 'Your categories changed. Refresh and try again.');
  if (before && after && count) {
    try {
      await Product.updateMany({ storeId, category: before }, { $set: { category: after }, $inc: { __v: 1 } });
    } catch (error) {
      // Standalone MongoDB has no cross-collection transactions. Only revert our own list.
      await Store.updateOne(
        { _id: storeId, sellerCategories: names },
        stored ? { $set: { sellerCategories: stored } } : { $unset: { sellerCategories: 1 } },
      );
      throw error;
    }
  }
  res.status(req.method === 'POST' ? 201 : 200).json(options(entries));
}

router.post('/', change);
router.put('/', change);
router.delete('/', change);
export default router;
