import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Design, Artwork, photoTypes, choiceTypes, premium } from '../models/Personalization.js';
import { fail } from '../middleware/tenant.js';

export const hash = (v) => createHash('sha256').update(v).digest('hex');
export const missing = () => fail(404, 'Design not found');
export const changed = () =>
  fail(409, 'Your design or product has changed. Reopen it to review the latest details.');
export const expiry = () => new Date(Date.now() + 7 * 86400000);
export const oid = z.string().regex(/^[a-f0-9]{24}$/);
export const transform = z
  .object({
    asset: oid,
    caption: z.string().trim().max(180).default(''),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    zoom: z.number().min(1).max(4),
    rotation: z.literal(0).or(z.literal(90)).or(z.literal(180)).or(z.literal(270)),
    fit: z.enum(['cover', 'contain']),
  })
  .strict();
export const revision = z.number().int().nonnegative();
export const draftSchema = z
  .object({
    revision,
    color: z.string().max(120),
    size: z.string().max(120),
    answers: z.record(z.string(), z.unknown()),
    confirmed: z.boolean(),
    variantPrice: z.number().nonnegative(),
  })
  .strict();

export function owner(req) {
  const secret = req.get('x-design-key');
  const guest = /^[a-f0-9]{64}$/.test(secret || '') ? hash(secret) : null;
  if (!guest && !req.user) throw fail(401, 'Open this design in the browser you used to create it.');
  return req.user ? { buyer: req.user._id } : { buyer: null, guest };
}
export async function loadDesign(req, id, productId, { includeHeld = false } = {}) {
  if (!oid.safeParse(id).success) throw missing();
  const scope = {
    _id: id,
    storeId: req.store._id,
    productId,
    state: includeHeld ? { $in: ['draft', 'held'] } : 'draft',
  };
  const identity = owner(req);
  let design = await Design.findOne({ ...scope, ...identity });
  if (!design && req.user && /^[a-f0-9]{64}$/.test(req.get('x-design-key') || '')) {
    // A signed-in checkout may adopt its own guest cart once by proving browser possession.
    design = await Design.findOneAndUpdate(
      {
        ...scope,
        state: 'draft',
        buyer: null,
        guest: hash(req.get('x-design-key')),
        expires: { $gt: new Date() },
      },
      { $set: { buyer: req.user._id }, $unset: { guest: 1 } },
      { returnDocument: 'after' },
    );
  }
  if (!design) throw missing();
  if (design.state === 'draft' && design.expires <= new Date())
    throw fail(410, 'This design expired. Remove it or start again.');
  return design;
}
export function baseVariant(product, color, size) {
  if (!product.variants.length && !color && !size) return { price: product.basePrice };
  const v = product.variants.find((v) => v.color === color)?.sizes.find((s) => s.size === size);
  if (!v) throw fail(400, 'Select an available color and size.');
  return v;
}
function present(v) {
  return Array.isArray(v) ? v.length > 0 : typeof v === 'string' && !!v.trim();
}
function check(condition, message) {
  if (!condition) throw fail(400, message);
}

export function evaluate(config, raw, files, price, confirmed) {
  const answers = Object.create(null),
    charges = [],
    used = new Set();
  const add = (label, amount) => {
    if (amount) charges.push({ label, amount });
  };
  add('Personalization', config.fee);
  for (const f of config.fields) {
    if (f.when) {
      const values = [answers[f.when.field]].flat();
      if (!f.when.values.some((v) => values.includes(v))) continue;
    }
    if (!Object.hasOwn(raw, f.id) || !present(raw[f.id])) {
      check(!Object.hasOwn(raw, f.id), 'Remove empty answers.');
      check(!f.required, 'Complete ' + f.label + '.');
      continue;
    }
    const v = raw[f.id];
    add(f.label, f.fee);
    if (photoTypes.includes(f.type)) {
      const list = z
        .array(transform)
        .min(Math.max(1, f.min || 1))
        .max(f.max ?? (f.type === 'photo' ? 1 : 20))
        .safeParse(v);
      check(list.success, 'Check photo count and placement for ' + f.label + '.');
      for (const pic of list.data) {
        const file = files.find((a) => a.id === pic.asset);
        if (!file || used.has(pic.asset)) throw missing();
        used.add(pic.asset);
        check(file.bytes <= f.mb * 1024 * 1024, 'Choose a smaller file for ' + f.label + '.');
        check(f.captions || !pic.caption, 'Captions are disabled.');
        const [w, h] = pic.rotation % 180 ? [file.height, file.width] : [file.width, file.height];
        const [rw, rh] = f.ratio.split(':').map(Number);
        const ratio = rw / rh || w / h;
        const edge = pic.fit === 'contain' ? Math.min(w, h) : Math.min(w, h, h * ratio, w / ratio);
        check(edge / pic.zoom >= f.minPixels, 'Use a larger photo or zoom out for ' + f.label + '.');
        check(
          f.orientation === 'any' || (f.orientation === 'portrait' ? h >= w : w >= h),
          'Check photo orientation for ' + f.label + '.',
        );
      }
      add(f.label + ' · additional photos', Math.max(0, list.data.length - f.included) * f.extra);
      answers[f.id] = list.data;
    } else if (choiceTypes.includes(f.type)) {
      const values = f.type === 'multi' ? v : [v];
      check(Array.isArray(values) && new Set(values).size === values.length, 'Check choices for ' + f.label + '.');
      for (const id of values) {
        if (f.type === 'checkbox') {
          check(id === 'yes', 'Invalid checkbox');
          continue;
        }
        const opt = f.options.find((o) => o.id === id);
        check(opt, 'Choose a valid option for ' + f.label + '.');
        add(f.label + ' · ' + opt.label, opt.fee);
      }
      answers[f.id] = v;
    } else {
      check(typeof v === 'string' && v.trim() === v && !/[<>\x00-\x08]/.test(v), 'Check ' + f.label + '.');
      if (f.type === 'date') check(z.iso.date().safeParse(v).success, 'Enter a valid date for ' + f.label + '.');
      else if (f.type === 'number')
        check(
          /^\d{1,16}$/.test(v) && Number(v) >= (f.min ?? 0) && Number(v) <= (f.max ?? 1000000),
          'Check the number for ' + f.label + '.',
        );
      else check(v.length >= (f.min || 1) && v.length <= (f.max ?? 1000), 'Check the length of ' + f.label + '.');
      answers[f.id] = v;
    }
  }
  check(Object.keys(answers).length === Object.keys(raw).length, 'Remove unknown or hidden answers.');
  check(!config.proof || confirmed, 'Confirm the layout, spelling and images first.');
  const total = charges.reduce((sum, c) => sum + c.amount, Math.round(price * 100));
  check(Number.isSafeInteger(total), 'Invalid price.');
  const digest = hash(JSON.stringify([config, answers, charges, total, confirmed]));
  return { answers, charges, total, digest };
}

export async function quoteDesigns(req, products, lines, items) {
  if (!req) throw fail(400, 'Use the store checkout for personalized items.');
  await premium(req.store);
  const seen = new Set();
  for (const [i, line] of lines.entries()) {
    if (!line.designId) continue;
    const p = products.get(String(line.productId).toLowerCase()),
      item = items[i];
    const d = await loadDesign(req, line.designId, p.id);
    if (
      seen.has(d.id) ||
      !d.ready ||
      d.revision !== line.designRevision ||
      d.config.version !== p.personalization?.version ||
      d.color !== item.color ||
      d.size !== (item.size || '') ||
      d.variantPrice !== item.price ||
      d.sizeId !== baseVariant(p, d.color, d.size).id
    )
      throw changed();
    const files = await Artwork.find({ storeId: req.store._id, designId: d.id, _id: { $in: d.assets } });
    const verified = evaluate(d.config, d.answers || {}, files, item.price, !!d.proofAt);
    if (verified.digest !== d.digest) throw changed();
    seen.add(d.id);
    Object.assign(item, {
      designId: d.id,
      designRevision: d.revision,
      variantPrice: item.price,
      price: verified.total / 100,
    });
    Object.defineProperty(item, 'designDigest', {
      value: hash(JSON.stringify([verified.digest, baseVariant(p, d.color, d.size).stock])),
    });
  }
}
export async function cleanDesigns() {
  for (const design of await Design.find({ state: 'draft', expires: { $lte: new Date() } }).limit(50)) {
    const result = await Design.deleteOne({
      _id: design.id,
      storeId: design.storeId,
      state: 'draft',
      revision: design.revision,
      expires: { $lte: new Date() },
    });
    if (result.deletedCount) await Artwork.deleteMany({ storeId: design.storeId, designId: design.id });
  }
  // Never apply a draft TTL to an accepted job or an outstanding payment.
  const days = Number(process.env.DESIGN_RETENTION_DAYS || 0);
  if (Number.isSafeInteger(days) && days > 0) {
    const Order = Design.db.model('Order');
    const cutoff = new Date(Date.now() - days * 86400000);
    const orders = Order.find({
      status: 'delivered',
      'shipping.deliveredAt': { $lt: cutoff },
      'items.designId': { $exists: true },
    })
      .select('storeId shipping +returnTerms +returnCases')
      .cursor();
    for await (const order of orders) {
      const window = Math.max(
        0,
        ...(order.returnTerms?.lines || []).flatMap((l) => [l.returns || 0, l.exchanges || 0]),
      );
      if (
        !order.returnTerms ||
        +order.shipping.deliveredAt + (window + 2) * 86400000 > Date.now() ||
        order.returnCases?.some(
          (c) => !['withdrawn', 'rejected', 'cancelled', 'exchanged', 'refunded', 'resolved'].includes(c.status),
        )
      )
        continue;
      await Design.updateMany(
        { orderId: order._id, storeId: order.storeId, state: 'ordered' },
        { $set: { state: 'archived' }, $unset: { answers: 1 } },
      );
      const ids = await Design.distinct('_id', { orderId: order._id, state: 'archived', storeId: order.storeId });
      await Artwork.deleteMany({ storeId: order.storeId, designId: { $in: ids } });
    }
  }
}
