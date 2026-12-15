import { Router } from 'express';
import { protect, adminOnly } from '../middleware/auth.js';
import { legacyStore, checkProductLimit } from '../middleware/tenant.js';
import upload from '../middleware/upload.js';
import { getAllProducts, loadProduct, writeProduct, deleteProduct } from '../controllers/productController.js';

const fields = [{ name: 'images' }, ...Array.from({ length: 10 }, (_, i) => ({ name: 'variantImages_' + i }))];
export function productRoutes(writeGuards = []) {
  const router = Router();
  router.get('/', getAllProducts);
  router.get('/:id', loadProduct, (req, res) => res.json(req.product));
  router.post('/', ...writeGuards, checkProductLimit, upload.fields(fields), writeProduct);
  router.put('/:id', ...writeGuards, loadProduct, upload.fields(fields), writeProduct);
  router.delete('/:id', ...writeGuards, deleteProduct);
  return router;
}

export default Router().use(legacyStore, productRoutes([protect, adminOnly]));
