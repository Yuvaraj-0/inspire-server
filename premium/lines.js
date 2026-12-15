import mongoose from 'mongoose';
import { fail } from '../middleware/tenant.js';
export function combineLines(input) {
  if (!Array.isArray(input) || !input.length || input.length > 250) throw fail(400, 'Supply 1 to 250 cart lines');
  const lines = new Map();
  for (const raw of input) {
    const { productId, color = '', size = '', quantity } = raw || {};
    if (
      !mongoose.isObjectIdOrHexString(productId) ||
      typeof color !== 'string' ||
      typeof size !== 'string' ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1
    )
      throw fail(400, 'Invalid cart item or quantity');
    const id = String(productId).toLowerCase();
    const key = JSON.stringify([id, color, size]);
    const combined = (lines.get(key)?.quantity || 0) + quantity;
    if (!Number.isSafeInteger(combined)) throw fail(400, 'Invalid quantity');
    lines.set(key, { productId: id, color, size, quantity: combined });
  }
  return [...lines.keys()].sort().map((key) => lines.get(key));
}
