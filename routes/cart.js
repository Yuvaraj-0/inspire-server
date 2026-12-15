import { Router } from 'express';
import mongoose from 'mongoose';
import { fail } from '../middleware/tenant.js';
import Cart from '../models/Cart.js';
import { protect } from '../middleware/auth.js';

const router = Router();

// All cart routes require authentication
router.use(protect);

function validateItem(item, mode) {
  const { productId, name, quantity, price, image, color, size } = item || {};
  if (!mongoose.isObjectIdOrHexString(productId) || [image, color, size].some(v => v !== undefined && typeof v !== 'string')) {
    throw fail(400, 'Invalid cart item');
  }
  const writing = mode === 'add' || mode === 'sync';
  if (writing && (typeof name !== 'string' || !name.trim() || typeof price !== 'number' ||
      price < 0 || !Number.isSafeInteger(Math.round(price * 100)))) throw fail(400, 'Invalid cart name or price');
  if ((quantity !== undefined || mode === 'update') &&
      (!Number.isSafeInteger(quantity) || quantity < (mode === 'update' ? 0 : 1))) throw fail(400, 'Invalid quantity');
  return { productId, name, quantity, price, image, color, size };
}

// GET /cart/:userId — get user's cart
router.get('/:userId', async (req, res, next) => {
  try {
    if (req.params.userId !== String(req.user._id)) return res.status(404).json({ error: 'Cart not found' });
    const cart = await Cart.findOne({ userId: req.user._id });
    res.json(cart || { userId: req.params.userId, items: [] });
  } catch (err) {
    next(err);
  }
});

// POST /cart/add — add item to cart (or increment qty if exists)
router.post('/add', async (req, res, next) => {
  try {
    const { productId, name, price, quantity, image, size, color } = validateItem(req.body, 'add');
    const userId = req.user._id;

    let cart = await Cart.findOne({ userId });

    if (!cart) {
      cart = await Cart.create({
        userId,
        items: [{ productId, name, price, quantity: quantity || 1, image, size, color }],
      });
      return res.status(201).json(cart);
    }

    // Check if same product + size already exists
    const idx = cart.items.findIndex(
      (i) => i.productId.toString() === productId && i.size === (size || '') && (i.color || '') === (color || '')
    );

    if (idx > -1) {
      cart.items[idx].quantity += quantity || 1;
    } else {
      cart.items.push({ productId, name, price, quantity: quantity || 1, image, size, color });
    }

    await cart.save();
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

// PUT /cart/update — update quantity of an item
router.put('/update', async (req, res, next) => {
  try {
    const { productId, size, color, quantity } = validateItem(req.body, 'update');
    const userId = req.user._id;

    const cart = await Cart.findOne({ userId });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });

    const idx = cart.items.findIndex(
      (i) => i.productId.toString() === productId && i.size === (size || '') && (i.color || '') === (color || '')
    );

    if (idx === -1) return res.status(404).json({ error: 'Item not found in cart' });

    if (quantity <= 0) {
      cart.items.splice(idx, 1);
    } else {
      cart.items[idx].quantity = quantity;
    }

    await cart.save();
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

// DELETE /cart/remove — remove item from cart
router.delete('/remove', async (req, res, next) => {
  try {
    const { productId, size, color } = validateItem(req.body, 'remove');
    const userId = req.user._id;

    const cart = await Cart.findOne({ userId });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });

    cart.items = cart.items.filter(
      (i) => !(i.productId.toString() === productId && i.size === (size || '') && (i.color || '') === (color || ''))
    );

    await cart.save();
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

// POST /cart/sync — bulk sync cart (merge localStorage cart on login)
router.post('/sync', async (req, res, next) => {
  try {
    if (!Array.isArray(req.body?.items) || req.body.items.length > 250) throw fail(400, 'Invalid cart items');
    const items = req.body.items.map(item => validateItem(item, 'sync'));
    const userId = req.user._id;

    let cart = await Cart.findOne({ userId });

    if (!cart) {
      cart = await Cart.create({ userId, items });
      return res.status(201).json(cart);
    }

    // Merge incoming items with existing cart
    for (const incoming of items) {
      const idx = cart.items.findIndex(
        (i) => i.productId.toString() === incoming.productId && i.size === (incoming.size || '') && (i.color || '') === (incoming.color || '')
      );
      if (idx > -1) {
        cart.items[idx].quantity += incoming.quantity || 1;
      } else {
        cart.items.push(incoming);
      }
    }

    await cart.save();
    res.json(cart);
  } catch (err) {
    next(err);
  }
});

// DELETE /cart/clear — clear entire cart (used after order placement)
router.delete('/clear', async (req, res, next) => {
  try {
    const userId = req.user._id;
    await Cart.findOneAndUpdate({ userId }, { items: [] });
    res.json({ message: 'Cart cleared' });
  } catch (err) {
    next(err);
  }
});

export default router;
