import { z } from 'zod';
import { verifyInlinePhoto } from '../services/image.js';
import { inlinePhoto, model, found, scope, record, read, text } from './core.js';
import { fail } from '../middleware/tenant.js';
import Product from '../models/Product.js';
import { WebsiteAsset } from '../models/StoreContent.js';
const hex = z.string().regex(/^#[a-f0-9]{6}$/i);
const fields = z
  .object({
    name: text().min(1),
    type: z.enum(['Announcement', 'Homepage', 'Festival', 'Countdown', 'Rotating', 'Coupon']),
    heading: text(200).min(1),
    description: text(500),
    image: text(40000),
    mobile: text(40000),
    background: hex,
    color: hex,
    button: text(45),
    destination: z
      .string()
      .regex(/^\/(?:products(?:\/[a-f0-9]{24}|\?category=[\w%+-]+)?|contact|about|cart|checkout)?$/),
    code: text(40),
    start: z.string().datetime(),
    end: z.string().datetime(),
    zone: z.enum(['Asia/Kolkata', 'UTC']),
    priority: z.number().int().min(0).max(999),
    visible: z.boolean(),
    dismissible: z.boolean(),
  })
  .strict()
  .refine((v) => Date.parse(v.end) > Date.parse(v.start), 'End must follow start');
export const Campaign = model('Campaign', {
  name: String,
  type: String,
  heading: String,
  description: String,
  image: String,
  mobile: String,
  background: String,
  color: String,
  button: String,
  destination: String,
  code: String,
  start: Date,
  end: Date,
  zone: String,
  priority: Number,
  visible: Boolean,
  dismissible: Boolean,
});
export function campaigns(shop, seller) {
  seller.get('/campaigns', async (req, res) => res.json(await Campaign.find(scope(req)).sort({ priority: -1 })));
  async function save(req, res) {
    const patch = read(fields, req.body);
    if (patch.destination.startsWith('/products/'))
      found(await Product.exists({ ...scope(req), _id: patch.destination.split('/')[2] }));
    for (const url of [patch.image, patch.mobile]) {
      if (!url) continue;
      if (inlinePhoto.safeParse(url).success) await verifyInlinePhoto(url);
      else if (!(await WebsiteAsset.exists({ ...scope(req), url })))
        throw fail(400, 'Upload a campaign image for this store');
    }
    res.json(
      req.params.id
        ? found(await Campaign.findOneAndUpdate(record(req), { $set: patch }, { returnDocument: 'after' }))
        : await Campaign.create({ ...scope(req), ...patch }),
    );
  }
  seller.post('/campaigns', save);
  seller.put('/campaigns/:id', save);
  seller.delete('/campaigns/:id', async (req, res) => {
    found(await Campaign.findOneAndDelete(record(req)));
    res.json({ ok: true });
  });
  shop.get('/campaigns', async (req, res) => {
    const now = new Date();
    const match = { ...scope(req), visible: true, end: { $gt: now } };
    const [rows, next] = await Promise.all([
      Campaign.find({ ...match, start: { $lte: now } })
        .sort({ priority: -1, createdAt: -1 })
        .select('-name -storeId -createdAt -__v'),
      Campaign.findOne({ ...match, start: { $gt: now } })
        .sort({ start: 1 })
        .select('start'),
    ]);
    res.json({ rows, now, next: next?.start });
  });
}
