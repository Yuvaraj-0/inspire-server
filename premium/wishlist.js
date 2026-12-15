import { z } from 'zod';
import { model, oid, scope, own, id, read, found } from './core.js';
import Product from '../models/Product.js';
import { protect } from '../middleware/auth.js';
export const Wish = model('Wish', { customerId: oid, productId: oid }, [{ customerId: 1, productId: 1 }]);
export function wishlist(shop) {
  const list = (req) => Wish.distinct('productId', own(req));
  shop.get('/wishlist', protect, async (req, res) => res.json(await list(req)));
  shop.post('/wishlist', protect, async (req, res) => {
    const { products: ids, merge } = read(
      z.object({ products: z.array(id).max(500), merge: z.literal(true).optional() }).strict(),
      req.body,
    );
    const allowed = await Product.distinct('_id', { ...scope(req), _id: { $in: ids } });
    if (!merge && ids.length === 1) found(allowed.length);
    await Promise.all(
      allowed.map((productId) =>
        Wish.updateOne({ ...own(req), productId }, { $setOnInsert: { productId } }, { upsert: true }).catch(
          (err) => {
            if (err.code !== 11000) throw err;
          },
        ),
      ),
    );
    res.json(await list(req));
  });
  shop.delete('/wishlist/:id', protect, async (req, res) => {
    await Wish.deleteOne({ ...own(req), productId: read(id, req.params.id) });
    res.json(await list(req));
  });
}
