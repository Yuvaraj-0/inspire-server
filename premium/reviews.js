import { z } from 'zod';
import { verifyInlinePhoto } from '../services/image.js';
import { inlinePhoto, model, oid, id, read, found, scope, own, record, text } from './core.js';
import { protect } from '../middleware/auth.js';
import { fail } from '../middleware/tenant.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';

const Review = model(
  'Review',
  {
    productId: oid,
    customerId: oid,
    orderId: oid,
    rating: Number,
    title: String,
    comment: String,
    images: [String],
    moderationStatus: String,
    sellerReply: String,
    reported: Boolean,
    platformHidden:Boolean,
  },
  [{ customerId: 1, orderId: 1, productId: 1 }],
);
const fields = z
  .object({
    rating: z.number().int().min(1).max(5),
    title: text().min(1),
    comment: text(1500).min(1),
    images: z.array(inlinePhoto).max(2).default([]),
  })
  .strict();
export async function ratings(storeId) {
  const rows = await Review.aggregate([
    { $match: { storeId, moderationStatus: 'published',platformHidden:{$ne:true} } },
    { $group: { _id: '$productId', average: { $avg: '$rating' }, count: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, { average: r.average, count: r.count }]));
}
export function reviews(shop, seller) {
  shop.get('/reviews/:product', async (req, res) => {
    const filter = { ...scope(req), productId: read(id, req.params.product), moderationStatus: 'published',platformHidden:{$ne:true} };
    const query = read(
      z.object({
        sort: z.enum(['recent', 'high', 'low']).default('recent'),
        photos: z.enum(['0', '1']).default('0'),
        page: z.coerce.number().int().min(1).max(10000).default(1),
      }),
      req.query,
    );
    const all = await Review.find(filter).select('rating').lean();
    const distribution = [5, 4, 3, 2, 1].map((n) => all.filter((r) => r.rating === n).length);
    if (query.photos === '1') filter['images.0'] = { $exists: true };
    const sort = query.sort === 'recent' ? {} : { rating: query.sort === 'high' ? -1 : 1 };
    const rows = await Review.find(filter)
      .sort({ ...sort, createdAt: -1, _id: -1 })
      .skip((query.page - 1) * 5)
      .limit(6)
      .select('rating title comment images sellerReply createdAt');
    res.json({
      distribution,
      total: all.length,
      average: all.reduce((n, r) => n + r.rating, 0) / (all.length || 1),
      rows: rows.slice(0, 5),
      more: rows.length > 5,
    });
  });
  shop.post('/reviews/:id/report', protect, async (req, res) => {
    found(
      await Review.findOneAndUpdate(
        { ...record(req), moderationStatus: 'published',platformHidden:{$ne:true} },
        { $set: { reported: true } },
      ),
    );
    res.json({ ok: true });
  });
  shop.get('/mine/:order/:product', protect, async (req, res) =>
    res.json(
      await Review.findOne({
        ...own(req),
        orderId: read(id, req.params.order),
        productId: read(id, req.params.product),
      }),
    ),
  );
  shop.post('/reviews', protect, async (req, res) => {
    const { orderId, productId, ...input } = read(fields.extend({ orderId: id, productId: id }), req.body);
    if (
      !(await Order.exists({
        ...scope(req),
        _id: orderId,
        userId: req.user._id,
        status: 'delivered',
        'items.productId': productId,
      }))
    )
      throw fail(403, 'A delivered purchase is required');
    found(await Product.exists({ ...scope(req), _id: productId }));
    for (const image of input.images) await verifyInlinePhoto(image);
    res
      .status(201)
      .json(await Review.create({ ...own(req), orderId, productId, ...input, moderationStatus: 'pending' }));
  });
  shop.put('/reviews/:id', protect, async (req, res) => {
    const patch = read(fields, req.body);
    for (const image of patch.images) await verifyInlinePhoto(image);
    res.json(
      found(
        await Review.findOneAndUpdate(
          { ...own(req), _id: req.params.id },
          { $set: { ...patch, moderationStatus: 'pending', sellerReply: '' } },
          { returnDocument: 'after' },
        ),
      ),
    );
  });
  shop.delete('/reviews/:id', protect, async (req, res) => {
    found(await Review.findOneAndDelete({ ...own(req), _id: req.params.id }));
    res.json({ ok: true });
  });
  seller.get('/reviews', async (req, res) =>
    res.json(await Review.find(scope(req)).select('-customerId -orderId').sort({ createdAt: -1 })),
  );
  seller.put('/reviews/:id', async (req, res) => {
    const patch = read(
      z
        .object({
          moderationStatus: z.enum(['published', 'hidden']).optional(),
          sellerReply: text(800).optional(),
          reported: z.literal(false).optional(),
        })
        .strict(),
      req.body,
    );
    found(await Review.findOneAndUpdate(record(req), { $set: patch }));
    res.json({ ok: true });
  });
}
