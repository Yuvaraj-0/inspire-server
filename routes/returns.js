import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import sharp from 'sharp';
import Order from '../models/Order.js';
import { fail } from '../middleware/tenant.js';
import upload from '../middleware/upload.js';
import { preparePhoto } from '../services/image.js';
import { hashKey } from '../services/returnTerms.js';
import { Evidence, view, missing, select, change, parseAction } from '../services/returns.js';

const hex = /^[a-f0-9]{24}$/;
const key = z.string().regex(/^[a-f0-9]{64}$/);
const unlockLimit = rateLimit({
  windowMs: 60000,
  limit: 30,
  message: { error: 'Please wait a minute before trying again.' },
});
const mutations = rateLimit({
  windowMs: 60000,
  limit: 80,
  message: { error: 'Please wait a minute before trying again.' },
});
const guest = { checkoutType: 'guest', userId: null };
const noCache = (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
};

export function casesFor(role) {
  const router = Router({ mergeParams: true });
  const admin = role === 'seller';
  router.use(noCache);
  if (role === 'guest')
    router.post('/access', unlockLimit, async (req, res) => {
      const data = z.object({ secret: key, next: key }).strict().safeParse(req.body);
      if (!data.success || !hex.test(req.params.orderId) || hashKey(data.data.secret) === data.data.next)
        throw fail(401, 'Use the private return key on the checkout device.');
      const session = randomBytes(32).toString('hex');
      const result = await Order.updateOne(
        {
          ...guest,
          _id: req.params.orderId,
          storeId: req.store._id,
          'returnAuth.digest': hashKey(data.data.secret),
          'returnAuth.expires': { $gt: new Date() },
        },
        {
          $set: {
            'returnAuth.digest': data.data.next,
            'returnAuth.session': hashKey(session),
            'returnAuth.until': new Date(Date.now() + 15 * 60000),
          },
        },
        { timestamps: false },
      );
      if (!result.modifiedCount) throw missing();
      res.json({ session });
    });
  router.use(async (req, res, next) => {
    const { orderId } = req.params;
    if (!hex.test(orderId)) throw missing();
    const scope = { _id: orderId, storeId: req.store._id };
    if (role === 'guest') {
      const token = req.get('authorization')?.match(/^Return ([a-f0-9]{64})$/)?.[1];
      if (!token) throw fail(401, 'Unlock returns on your checkout device.');
      Object.assign(scope, guest, {
        'returnAuth.session': hashKey(token),
        'returnAuth.until': { $gt: new Date() },
        'returnAuth.expires': { $gt: new Date() },
      });
    } else if (!admin) scope.userId = req.user._id;
    req.caseScope = scope;
    next();
  });
  if (role === 'guest')
    router.post('/revoke', async (req, res) => {
      const result = await Order.updateOne(req.caseScope, { $unset: { returnAuth: 1 } }, { timestamps: false });
      if (!result.modifiedCount) throw missing();
      res.json({ revoked: true });
    });
  async function details(req, res) {
    const order = await Order.findOne(req.caseScope).select(select);
    if (!order || order.status !== 'delivered') throw missing();
    const output = await view(order, admin);
    if (req.method === 'GET' && req.params.caseId) {
      output.cases = output.cases.filter((c) => c.id === req.params.caseId);
      if (!output.cases.length) throw missing();
    }
    res.json(output);
  }
  router.get('/', details);
  router.get('/:caseId', details);
  router.get('/:caseId/photos/:photoId', async (req, res) => {
    const { caseId, photoId } = req.params;
    if (
      !hex.test(caseId) ||
      !hex.test(photoId) ||
      !(await Order.exists({ ...req.caseScope, returnCases: { $elemMatch: { id: caseId, photos: photoId } } }))
    )
      throw missing();
    const photo = await Evidence.findOne({
      _id: photoId,
      storeId: req.store._id,
      orderId: req.params.orderId,
      caseId,
    }).select('+data');
    if (!photo) throw missing();
    res.json({ image: 'data:image/webp;base64,' + photo.data.toString('base64') });
  });
  async function authorize(req, res, next) {
    const { caseId, action } = req.params;
    if (caseId && (!hex.test(caseId) || action === 'create')) throw missing();
    if (
      !(await Order.exists({ ...req.caseScope, status: 'delivered', ...(caseId && { 'returnCases.id': caseId }) }))
    )
      throw missing();
    if (req.is('multipart/form-data')) {
      if (caseId && action !== 'reply') throw fail(400, 'Photos can be added on submission and reply.');
      return upload.array('photos', 5)(req, res, (err) =>
        next(err ? fail(400, 'Choose up to five JPEG, PNG or WebP photos, each up to 5 MB.') : undefined),
      );
    }
    next();
  }
  async function submit(req, res) {
    const { caseId, action = 'create' } = req.params;
    let body = req.body;
    if (req.is('multipart/form-data')) {
      if (Object.keys(body).length !== 1) throw fail(400, 'Send one request with the photos.');
      try {
        body = JSON.parse(body.data);
      } catch {
        throw fail(400, 'Invalid request');
      }
    }
    const input = parseAction(role, action, body);
    const photos = [];
    for (const file of req.files || []) {
      const { bytes } = await preparePhoto(file);
      try {
        photos.push(
          await sharp(bytes)
            .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer(),
        );
      } catch {
        throw fail(503, 'Could not prepare your photo. Retry or remove it.');
      }
    }
    await change(req.caseScope, role, req.user?.id || 'guest', caseId, action, input, photos);
    return details(req, res);
  }
  router.post('/', mutations, authorize, submit);
  router.post('/:caseId/:action', mutations, authorize, submit);
  return router;
}

export const sellerReturns = Router();
sellerReturns.use(noCache);
sellerReturns.use('/orders/:orderId', casesFor('seller'));
sellerReturns.get('/', async (req, res) => {
  const { filter = '', q = '', page = '1' } = req.query;
  if (
    typeof q !== 'string' ||
    q.length > 80 ||
    !['', 'review', 'shipping', 'received', 'exchanges', 'refunds', 'exceptions', 'closed'].includes(filter) ||
    !/^\d{1,6}$/.test(page) ||
    +page < 1
  )
    throw fail(400, 'Check the search and page.');
  const search = new RegExp(q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const match =
    filter === 'received'
      ? [{ $match: { receivedAt: { $exists: true } } }]
      : filter
        ? [{ $match: { bucket: filter } }]
        : [];
  const [result] = await Order.aggregate([
    { $match: { storeId: req.store._id, 'returnCases.0': { $exists: true } } },
    { $unwind: '$returnCases' },
    {
      $project: {
        _id: 0,
        orderId: { $toString: '$_id' },
        id: '$returnCases.id',
        name: '$returnCases.name',
        bucket: '$returnCases.bucket',
        receivedAt: '$returnCases.receivedAt',
        status: '$returnCases.status',
        updatedAt: '$returnCases.updatedAt',
        remedy: '$returnCases.remedy',
        reason: '$returnCases.reason',
      },
    },
    ...(q ? [{ $match: { $or: [{ id: search }, { name: search }, { orderId: search }] } }] : []),
    {
      $facet: {
        received: [{ $match: { receivedAt: { $exists: true } } }, { $count: 'count' }],
        counts: [{ $group: { _id: '$bucket', count: { $sum: 1 } } }],
        items: [...match, { $sort: { updatedAt: -1, id: 1 } }, { $skip: (+page - 1) * 12 }, { $limit: 12 }],
      },
    },
  ]);
  res.json({ ...result, received: result.received[0]?.count || 0 });
});
