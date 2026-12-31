import mongoose from 'mongoose';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { fail, planFor } from '../middleware/tenant.js';
import { WebsiteAsset } from './StoreContent.js';

const oid = mongoose.Schema.Types.ObjectId;
const make = (name, fields) =>
  mongoose.model(
    name,
    new mongoose.Schema(
      {
        storeId: { type: oid, required: true, immutable: true, index: true },
        ...fields,
      },
      { strict: 'throw', timestamps: true },
    ),
  );
export const PrintPreset = make('PrintPreset', { name: String, config: Object });
export const Design = make('ProductDesign', {
  productId: oid,
  buyer: oid,
  editing: oid,
  sourceRevision: Number,
  guest: { type: String, select: false },
  revision: { type: Number, default: 0 },
  state: { type: String, default: 'draft' },
  expires: { type: Date, index: true },
  config: Object,
  answers: Object,
  assets: [String],
  proofAt: Date,
  ready: Boolean,
  color: String,
  size: String,
  variantPrice: Number,
  sizeId: String,
  charges: Array,
  total: Number,
  digest: String,
  claim: String,
  orderId: oid,
  lineId: oid,
  stage: String,
  history: Array,
});
export const Artwork = make('DesignArtwork', {
  designId: { type: oid, index: true },
  width: Number,
  height: Number,
  mime: String,
  bytes: Number,
  original: { type: Buffer, select: false },
  preview: { type: Buffer, select: false },
});

export const choiceTypes = ['select', 'multi', 'font', 'swatch', 'checkbox'];
export const photoTypes = ['photo', 'gallery'];
const key = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((k) => !Object.hasOwn(Object.prototype, k));
const text = (n) =>
  z
    .string()
    .trim()
    .max(n)
    .regex(/^[^<>\x00-\x08\x0b\x0c\x0e-\x1f]*$/);
const count = (min, max) => z.number().int().min(min).max(max);
const fee = count(0, 10000000).default(0);
const image = z.string().max(2000).default('');
const option = z
  .object({
    id: key,
    label: text(70).min(1),
    fee,
    image,
    swatch: z
      .string()
      .regex(/^#[a-f0-9]{6}$/i)
      .optional(),
    font: z.enum(['sans-serif', 'serif', 'monospace', 'cursive']).optional(),
  })
  .strict();
const unique = (list) => new Set(list.map((v) => v.id)).size === list.length;
const field = z
  .object({
    id: key,
    label: text(80).min(1),
    type: z.enum(['text', 'message', 'number', 'date', ...choiceTypes, ...photoTypes]),
    hint: text(240).default(''),
    placeholder: text(100).default(''),
    required: z.boolean().default(false),
    fee,
    min: count(0, 1000000).optional(),
    max: count(1, 1000000).optional(),
    options: z.array(option).max(20).refine(unique).default([]),
    when: z
      .object({ field: key, values: z.array(key).min(1).max(20) })
      .strict()
      .optional(),
    ratio: z.enum(['free', '1:1', '4:3', '3:4', '16:9', '3:2', '2:3']).default('free'),
    orientation: z.enum(['any', 'portrait', 'landscape']).default('any'),
    minPixels: count(0, 10000).default(0),
    mb: count(1, 5).default(5),
    included: count(0, 20).default(1),
    extra: fee,
    captions: z.boolean().default(false),
  })
  .strict()
  .refine(
    (f) =>
      (f.min ?? 0) <=
        (f.max ?? (f.type === 'photo' ? 1 : f.type === 'gallery' ? 20 : f.type === 'number' ? 1000000 : 1000)) &&
      (!choiceTypes.includes(f.type) || f.type === 'checkbox' || f.options.length > 0) &&
      (f.type !== 'photo' || (f.max ?? 1) === 1) &&
      (f.type !== 'gallery' || (f.max ?? 20) <= 20) &&
      (!['text', 'message'].includes(f.type) || (f.max ?? 1) <= 1000),
  );
const coord = z.number().min(0).max(1);
const area = z
  .object({
    id: key,
    field: key,
    index: count(0, 19).default(0),
    x: coord,
    y: coord,
    w: coord,
    h: coord,
    align: z.enum(['left', 'center', 'right']).default('center'),
    fontField: key.optional(),
    colorField: key.optional(),
  })
  .strict()
  .refine((a) => a.w >= 0.03 && a.h >= 0.03 && a.x + a.w <= 1.00001 && a.y + a.h <= 1.00001);
const mockup = z
  .object({
    id: key,
    name: text(60).min(1),
    image,
    color: text(100).default(''),
    size: text(80).default(''),
    zones: z.array(area).max(20).refine(unique),
  })
  .strict();
export const schema = z
  .object({
    mode: z.enum(['required', 'optional', 'off']),
    title: text(80).min(1),
    instructions: text(500).default(''),
    button: text(45).default('Personalize'),
    tips: text(300).default(''),
    lead: text(100).default(''),
    example: image,
    fee,
    badge: z.boolean().default(true),
    proof: z.boolean().default(true),
    fields: z.array(field).max(24).refine(unique),
    mockups: z.array(mockup).max(8).refine(unique).default([]),
  })
  .strict()
  .refine((c) => {
    if (c.mode !== 'off' && !c.fields.length) return false;
    const prior = new Map();
    let photos = 0;
    for (const f of c.fields) {
      if (f.when) {
        const source = prior.get(f.when.field);
        if (
          !source ||
          !choiceTypes.includes(source.type) ||
          !f.when.values.every((v) =>
            source.type === 'checkbox' ? v === 'yes' : source.options.some((o) => o.id === v),
          )
        )
          return false;
      }
      prior.set(f.id, f);
      if (photoTypes.includes(f.type)) photos += f.max ?? (f.type === 'photo' ? 1 : 20);
    }
    return (
      photos <= 20 &&
      c.mockups.every(
        (m) =>
          m.image &&
          m.zones.every(
            (a) =>
              prior.has(a.field) &&
              (!a.fontField || prior.get(a.fontField)?.type === 'font') &&
              (!a.colorField || prior.get(a.colorField)?.type === 'swatch'),
          ),
      )
    );
  });

export async function checkConfig(storeId, raw) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 48000)
    throw fail(400, 'Check personalization fields, labels, conditions, photo limits and print areas.');
  const c = parsed.data;
  const urls = new Set(
    [
      c.example,
      ...c.mockups.map((m) => m.image),
      ...c.fields.flatMap((f) => f.options.map((o) => o.image)),
    ].filter(Boolean),
  );
  if (urls.size && (await WebsiteAsset.countDocuments({ storeId, url: { $in: [...urls] } })) !== urls.size)
    throw fail(400, 'Choose example and mockup images uploaded by this store.');
  return c;
}
export async function premium(store) {
  if (!(await planFor(store.ownerId)).features.personalizedProducts)
    throw fail(403, 'Personalized products require Premium.');
}
export async function configureProduct(req, raw, previous) {
  let value = raw;
  try {
    if (typeof value === 'string') value = JSON.parse(value);
  } catch {
    throw fail(400, 'Invalid personalization settings.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw fail(400, 'Check personalization settings.');
  const { version, ...input } = value;
  const existing = previous?.personalization;
  if ((existing?.version || undefined) !== version)
    throw fail(409, 'Personalization changed. Reload this product.');
  if (input.mode === 'off' && existing && Object.keys(input).length === 1)
    return { ...existing, mode: 'off', version: randomUUID() };
  await premium(req.store);
  return { ...(await checkConfig(req.store._id, input)), version: randomUUID() };
}
export function publicProduct(product, active) {
  const result = product.toJSON(),
    c = result.personalization;
  if (c && (!active || c.mode === 'off')) {
    if (c.mode === 'required') result.personalization = { mode: 'paused' };
    else delete result.personalization;
  }
  return result;
}
