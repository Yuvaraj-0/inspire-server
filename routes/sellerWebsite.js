import { Router } from 'express';
import { z } from 'zod';
import StoreContent, { WebsiteAsset } from '../models/StoreContent.js';
import { fail, planFor } from '../middleware/tenant.js';
import upload, { supportedImage } from '../middleware/upload.js';
import { uploadWebsiteImage, deleteImage } from '../config/cloudinary.js';
import { prepareDraft, sellerWebsite } from '../services/website.js';

// Mounted after protect and getMyStore.
const router = Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

async function load(store) {
  const [record, { tier: plan }] = await Promise.all([
    StoreContent.findOne({ storeId: store._id }).select('draft revision updatedAt lastPublishedAt published.template published.fallbackTemplate published.returns').lean(),
    planFor(store.ownerId),
  ]);
  return { record, plan };
}

router.get('/', async (req, res) => {
  const { record, plan } = await load(req.store);
  res.json(sellerWebsite(record, plan));
});

const saveRequest = z.object({
  revision: z.number().int().safe().nonnegative(),
  draft: z.record(z.string(),z.unknown()).refine(value => Object.keys(value).length > 0),
}).strict();
const conflict = () => fail(409, 'Website changed. Reload the latest draft before saving again.');

// Publishing can include the latest edits in the same atomic write, or just the
// current revision when the seller is publishing a previously saved draft.
const publishRequest = saveRequest.extend({ draft: saveRequest.shape.draft.optional() });
async function save(req, res, publish) {
  const input = (publish ? publishRequest : saveRequest).safeParse(req.body);
  if (!input.success) throw fail(400, 'Send the current revision and website draft');
  const { revision, draft: changes } = input.data;
  const storeId = req.store._id;
  await StoreContent.init();
  const { record, plan } = await load(req.store);
  if (revision !== (record?.revision ?? 0)) throw conflict();
  const draft = await prepareDraft(storeId, record, plan, changes ?? {});
  if (publish && draft.returns.configured && !(draft.policies.returnPolicy.enabled && draft.policies.returnPolicy.content.trim()))
    throw fail(400, 'Enable Returns and add the policy text before publishing return settings.');
  const fields = publish ? { draft, published: draft, lastPublishedAt: new Date() } : { draft };
  try {
    // The unique store index protects concurrent first saves. The revision
    // predicate protects every subsequent edit, even across API processes.
    const saved = await StoreContent.findOneAndUpdate(
      { storeId, revision }, { $set: fields, $inc: { revision: 1 } },
      { upsert: !record, returnDocument: 'after', runValidators: true },
    ).lean();
    if (!saved) throw conflict();
    res.json(sellerWebsite(saved, plan));
  } catch (err) {
    if (err.code === 11000) throw conflict();
    throw err;
  }
}

router.put('/draft', (req, res) => save(req, res, false));
router.post('/publish', (req, res) => save(req, res, true));

const uploadFields = z.object({
  folder: z.enum(['branding', 'banners', 'categories', 'about', 'seo']),
}).strict();

router.post('/upload', upload.single('image'), async (req, res) => {
  const fields = uploadFields.safeParse(req.body);
  if (!fields.success) throw fail(400, 'Choose a valid website image folder');
  if (!supportedImage(req.file)) throw fail(400, 'Choose a PNG, JPEG or WebP image up to 5 MB');
  const storeId = req.store._id;
  let asset;
  try {
    asset = await uploadWebsiteImage(req.file, storeId, fields.data.folder);
  } catch (err) {
    if (err.publicMessage) throw err;
    throw fail(502, 'Image upload failed. Please try again.');
  }
  // Uploading never rewrites a draft or removes assets still in use.
  try {
    await WebsiteAsset.create({ storeId, url: asset.url, publicId: asset.publicId });
  } catch (error) {
    await deleteImage(asset.publicId).catch(() => console.warn('Failed to remove an unused website image'));
    throw error;
  }
  res.status(201).json({ url: asset.url });
});

export default router;
