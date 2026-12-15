import mongoose from 'mongoose';
import { z } from 'zod';
import { fail, planFor } from '../middleware/tenant.js';
export const inlinePhoto = z
  .string()
  .max(40000)
  .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/)
  .refine((value) => {
    const bytes = Buffer.from(value.slice(23), 'base64');
    return (
      bytes.length > 50 && bytes.subarray(-2).toString('hex') === 'ffd9' && bytes.includes(Buffer.from([255, 218]))
    );
  });
export const oid = mongoose.Schema.Types.ObjectId;
export const id = z.string().regex(/^[a-f0-9]{24}$/);
export const text = (n = 120) => z.string().trim().max(n);
export function model(name, fields, indexes = []) {
  const schema = new mongoose.Schema(
    { storeId: { type: oid, required: true, immutable: true, index: !indexes.length }, ...fields },
    { timestamps: true, strict: 'throw' },
  );
  for (const fields of indexes) schema.index({ storeId: 1, ...fields }, { unique: true });
  return mongoose.model(name, schema);
}
export function read(schema, input) {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw fail(
      400,
      'Check ' +
        (parsed.error.issues[0].path.join('.') || 'request fields') +
        '. ' +
        parsed.error.issues[0].message,
    );
  return parsed.data;
}
export function found(row) {
  if (!row) throw fail(404, 'Record not found');
  return row;
}
export async function requirePremium(req, res, next) {
  const { features } = await planFor(req.store.ownerId);
  if (!features.premiumTools) throw fail(403, 'This tool requires Premium');
  res.set('Cache-Control', 'private, no-store');
  next();
}
export function scope(req) {
  return { storeId: req.store._id };
}
export function own(req) {
  return { ...scope(req), customerId: req.user._id };
}
export function record(req) {
  return { ...scope(req), _id: req.params.id };
}
export const preferences = model(
  'ShopPreference',
  { online: Boolean, hideBranding: Boolean, footer: String, favicon: String, delay: Number, incentive: String },
  [{}],
);
export async function preference(req, patch) {
  return preferences.findOneAndUpdate(scope(req), { $set: patch }, { upsert: true, returnDocument: 'after' });
}
