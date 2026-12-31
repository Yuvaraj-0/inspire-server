import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import sharp from 'sharp';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { Artwork, Design, PrintPreset, premium, checkConfig } from '../models/Personalization.js';
import {
  owner,
  missing,
  changed,
  expiry,
  oid,
  revision,
  loadDesign,
  draftSchema,
  baseVariant,
  evaluate,
} from '../services/designs.js';
import { fail } from '../middleware/tenant.js';
import { optionalAuth, protect } from '../middleware/auth.js';
import upload from '../middleware/upload.js';
import { atomic } from '../services/inventory.js';
import { preparePhoto } from '../services/image.js';

const limit = rateLimit({
  windowMs: 60000,
  limit: 75,
  skip: (req) => req.method === 'GET',
  message: { error: 'Too many design changes. Wait a minute and retry.' },
});
function parse(schema, input) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw fail(400, 'Check design fields and try again.');
  return parsed.data;
}
const cache = (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
};
const guard = async (req, res, next) => {
  await premium(req.store);
  next();
};
export const presets = Router();
presets.use(cache, guard);
presets.get('/', async (req, res) =>
  res.json(await PrintPreset.find({ storeId: req.store._id }).sort({ updatedAt: -1 })),
);
async function savePreset(req, res) {
  const { name, config } = parse(
    z.object({ name: z.string().trim().min(1).max(70), config: z.unknown() }).strict(),
    req.body,
  );
  const data = { name, config: await checkConfig(req.store._id, config) };
  const storeId = req.store._id;
  const saved = req.params.id
    ? await PrintPreset.findOneAndUpdate(
        { storeId, _id: req.params.id },
        { $set: data },
        { returnDocument: 'after' },
      )
    : await PrintPreset.create({ storeId, ...data });
  if (!saved) throw missing();
  res.json(saved);
}
presets.post('/', savePreset);
presets.put('/:id', savePreset);
presets.delete('/:id', async (req, res) => {
  if (!(await PrintPreset.deleteOne({ storeId: req.store._id, _id: req.params.id })).deletedCount) throw missing();
  res.json({ ok: true });
});

function present(d) {
  return {
    id: d.id,
    config: d.config,
    answers: d.answers || {},
    color: d.color,
    size: d.size,
    charges: d.charges,
    total: d.total,
    variantPrice: d.variantPrice,
    revision: d.revision,
    confirmed: !!d.proofAt,
    proofAt: d.proofAt,
    state: d.state,
    stage: d.stage,
    history: d.history?.map(({ at, stage }) => ({ at, stage })),
    expires: d.expires,
  };
}
async function photo(d, id, full) {
  if (!oid.safeParse(id).success || !d.assets.includes(id)) throw missing();
  const row = await Artwork.findOne({ storeId: d.storeId, designId: d.id, _id: id }).select(
    full ? '+original' : '+preview',
  );
  if (!row) throw missing();
  return {
    id: row.id,
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    image:
      'data:' +
      (full ? row.mime : 'image/webp') +
      ';base64,' +
      (full ? row.original : row.preview).toString('base64'),
  };
}
export const designs = Router({ mergeParams: true });
designs.use(cache, optionalAuth, limit, guard, async (req, res, next) => {
  const p = await Product.findOne({ storeId: req.store._id, _id: req.params.productId, hidden: { $ne: true } });
  if (!p) throw missing();
  if (!p.personalization || p.personalization.mode === 'off') throw changed();
  req.personalProduct = p;
  next();
});
designs.post('/', async (req, res) => {
  const { version } = parse(z.object({ version: z.string().uuid() }).strict(), req.body);
  const config = req.personalProduct.personalization;
  if (config.version !== version) throw changed();
  const d = await Design.create({
    storeId: req.store._id,
    productId: req.personalProduct.id,
    config,
    ...owner(req),
    expires: expiry(),
  });
  res.status(201).json(present(d));
});
designs.use('/:designId', async (req, res, next) => {
  const d = await loadDesign(req, req.params.designId, req.personalProduct.id, { includeHeld: true });
  req.design = d;
  next();
});
const cas = (d) => ({
  _id: d.id,
  buyer: d.buyer ?? null,
  storeId: d.storeId,
  productId: d.productId,
  revision: d.revision,
  state: 'draft',
  expires: { $gt: new Date() },
});
designs.get('/:designId', async (req, res) => res.json(present(req.design)));
designs.get('/:designId/assets/:asset', async (req, res) =>
  res.json(await photo(req.design, req.params.asset, false)),
);
async function update(req, res) {
  const body = parse(draftSchema, req.body),
    d = req.design;
  if (d.revision !== body.revision || d.config.version !== req.personalProduct.personalization.version)
    throw changed();
  const variant = baseVariant(req.personalProduct, body.color, body.size);
  if (variant.price !== body.variantPrice) throw changed();
  const files = await Artwork.find({ storeId: d.storeId, designId: d.id, _id: { $in: d.assets } });
  const verified = evaluate(d.config, body.answers, files, variant.price, body.confirmed);
  const assets = Object.values(verified.answers)
    .flat()
    .map((a) => a.asset)
    .filter(Boolean);
  const saved = await atomic(async (undo) => {
    // Retire the previous proof only when its replacement has fully validated.
    // A concurrent payment, save or duplicate tab must not replace an accepted line.
    if (d.editing) {
      const source = {
        _id: d.editing,
        storeId: d.storeId,
        productId: d.productId,
        ...owner(req),
        revision: d.sourceRevision,
      };
      const original = await Design.findOneAndUpdate(
        { ...source, state: 'draft', ready: true, expires: { $gt: new Date() } },
        { $set: { ready: false, expires: new Date(0) } },
      );
      if (!original) throw changed();
      if (undo)
        undo.push(() =>
          Design.updateOne({ ...source, state: 'draft' }, { $set: { ready: true, expires: original.expires } }),
        );
    }
    const next = await Design.findOneAndUpdate(
      cas(d),
      {
        $unset: { editing: 1, sourceRevision: 1 },
        $set: {
          ...verified,
          assets,
          ready: true,
          color: body.color,
          size: body.size,
          variantPrice: variant.price,
          sizeId: variant.id,
          proofAt: body.confirmed ? new Date() : null,
          expires: expiry(),
        },
        $inc: { revision: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!next) throw changed();
    const unused = d.assets.filter((id) => !assets.includes(id));
    if (unused.length) await Artwork.deleteMany({ storeId: d.storeId, designId: d.id, _id: { $in: unused } });
    return next;
  });
  res.json(present(saved));
}
designs.post('/:designId/save', update);
designs.patch('/:designId', update);
async function discard(req, res) {
  const d = req.design;
  if (parse(z.object({ revision }).strict(), req.body).revision !== d.revision) throw changed();
  await atomic(async () => {
    if (!(await Design.deleteOne(cas(d))).deletedCount) throw changed();
    await Artwork.deleteMany({ storeId: d.storeId, designId: d.id });
  });
  res.json({ ok: true });
}
designs.delete('/:designId', discard);
designs.post('/:designId/discard', discard);

designs.post('/:designId/duplicate', async (req, res) => {
  const d = req.design;
  const input = parse(z.object({ revision, edit: z.boolean().optional() }).strict(), req.body);
  if (
    d.state !== 'draft' ||
    !d.ready ||
    d.revision !== input.revision ||
    req.personalProduct.personalization.version !== d.config.version
  )
    throw changed();
  const copy = await atomic(async (undo) => {
    if (!(await Design.exists(cas(d)))) throw changed();
    const clone = await Design.create({
      storeId: d.storeId,
      productId: d.productId,
      config: d.config,
      expires: expiry(),
      ...owner(req),
      ...(input.edit && { editing: d.id, sourceRevision: d.revision, revision: d.revision }),
      color: d.color,
      size: d.size,
      variantPrice: d.variantPrice,
      sizeId: d.sizeId,
    });
    if (undo)
      undo.push(async () => {
        await Artwork.deleteMany({ designId: clone.id });
        await Design.deleteOne({ _id: clone.id });
      });
    const answers = structuredClone(d.answers || {});
    for (const ref of Object.values(answers)
      .flat()
      .filter((v) => v.asset)) {
      const file = await Artwork.findOne({ _id: ref.asset, storeId: d.storeId, designId: d.id }).select(
        '+original +preview',
      );
      if (!file) throw missing();
      const { width, height, mime, bytes, original, preview } = file;
      const replacement = await Artwork.create({
        storeId: d.storeId,
        designId: clone.id,
        width,
        height,
        mime,
        bytes,
        original,
        preview,
      });
      ref.asset = replacement.id;
      clone.assets.push(ref.asset);
    }
    clone.answers = answers;
    return clone.save();
  });
  res.status(201).json(present(copy));
});
designs.post(
  '/:designId/assets',
  (req, res, next) => {
    if (
      req.design.state !== 'draft' ||
      req.design.ready ||
      req.design.config.version !== req.personalProduct.personalization.version
    )
      throw changed();
    if (req.design.assets.length >= 20)
      throw fail(400, 'Remove a photo first. A design can have up to 20 photos.');
    upload.single('image')(req, res, (err) =>
      next(err ? fail(400, 'Choose one JPEG, PNG or WebP up to 5 MB.') : undefined),
    );
  },
  async (req, res) => {
    const d = req.design;
    if (
      parse(z.object({ revision: z.coerce.number().int().nonnegative() }).strict(), req.body).revision !==
      d.revision
    )
      throw changed();
    const { bytes: original, format } = await preparePhoto(req.file, { master: true });
    if (original.length > 12000000) throw fail(400, 'Use a smaller print image.');
    const { width, height } = await sharp(original).metadata();
    const preview = await sharp(original)
      .resize(900, 900, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84 })
      .toBuffer();
    const file = await atomic(async (undo) => {
      const previous = await Artwork.find({ designId: d.id, storeId: d.storeId }).select('bytes');
      if (previous.reduce((n, f) => n + f.bytes, req.file.size) > 40 * 1024 * 1024)
        throw fail(400, 'Maximum 40 MB of photos per design.');
      const entry = await Artwork.create({
        designId: d.id,
        storeId: d.storeId,
        bytes: req.file.size,
        width,
        height,
        mime: 'image/' + format,
        original,
        preview,
      });
      if (undo) undo.push(() => Artwork.deleteOne({ _id: entry.id, designId: d.id }));
      const result = await Design.updateOne(cas(d), {
        $push: { assets: entry.id },
        $inc: { revision: 1 },
        $set: { expires: expiry() },
      });
      if (!result.modifiedCount) throw changed();
      return entry;
    }).catch((e) => {
      if (e.status) throw e;
      throw fail(503, 'Private image storage is unavailable. Keep this page open and retry.');
    });
    res.json({ asset: file.id, revision: d.revision + 1, width, height, bytes: file.bytes });
  },
);
async function remove(req, res) {
  const d = req.design;
  if (parse(z.object({ revision }).strict(), req.body).revision !== d.revision || d.ready) throw changed();
  if (!d.assets.includes(req.params.asset)) throw missing();
  await atomic(async () => {
    const r = await Design.updateOne(cas(d), { $pull: { assets: req.params.asset }, $inc: { revision: 1 } });
    if (!r.modifiedCount) throw changed();
    await Artwork.deleteOne({ _id: req.params.asset, designId: d.id, storeId: d.storeId });
  });
  res.json({ revision: d.revision + 1 });
}
designs.post('/:designId/assets/:asset/remove', remove);
designs.delete('/:designId/assets/:asset', remove);

export function jobs(seller) {
  const router = Router({ mergeParams: true });
  router.use(cache);
  if (!seller) router.use(protect);
  router.use(async (req, res, next) => {
    const { orderId, lineId } = req.params;
    if (![orderId, lineId].every((id) => oid.safeParse(id).success)) throw missing();
    const scope = {
      storeId: req.store._id,
      _id: orderId,
      'items._id': lineId,
      ...(!seller && { userId: req.user._id }),
    };
    const order = await Order.findOne(scope).select('items status');
    const line = order?.items.id(lineId);
    if (!line?.designId) throw missing();
    const d = await Design.findOne({
      storeId: req.store._id,
      orderId,
      lineId,
      _id: line.designId,
      state: 'ordered',
      productId: line.productId,
    });
    if (!d) throw missing();
    req.design = d;
    req.jobOrder = order;
    next();
  });
  router.get('/', (req, res) => res.json(present(req.design)));
  router.get('/assets/:asset', async (req, res) =>
    res.json(await photo(req.design, req.params.asset, seller && req.query.download === '1')),
  );
  if (seller)
    router.post('/stage', async (req, res) => {
      const { stage } = parse(z.object({ stage: z.enum(['producing', 'ready']) }).strict(), req.body);
      const d = req.design;
      if (d.stage === stage) return res.json(present(d));
      if (['cancelled', 'delivered'].includes(req.jobOrder.status)) throw fail(409, 'This order is closed.');
      const next = await Design.findOneAndUpdate(
        {
          _id: d.id,
          storeId: d.storeId,
          orderId: d.orderId,
          lineId: d.lineId,
          state: 'ordered',
          stage: stage === 'ready' ? 'producing' : 'received',
        },
        { $set: { stage }, $push: { history: { stage, at: new Date(), actor: req.user.id } } },
        { returnDocument: 'after' },
      );
      if (!next) throw changed();
      res.json(present(next));
    });
  return router;
}
