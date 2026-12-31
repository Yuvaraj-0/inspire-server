import {configureProduct} from '../models/Personalization.js';
import { productRule } from '../models/ReturnPolicy.js';
import Product from '../models/Product.js';
import { uploadImage, deleteImage } from '../config/cloudinary.js';
import { fail, insertProduct } from '../middleware/tenant.js';

const editable = new Set(['personalization','returnRule','name', 'category', 'description', 'basePrice', 'variants', 'existingImages', 'images']);

function allImages(product) {
  return [...product.images, ...product.variants.flatMap(v => v.images)];
}

async function cleanup(assets, storeId) {
  const owned = assets.filter(asset => asset.publicId.startsWith(`nextlevell-products/${storeId}/`));
  await Promise.all(owned.map(asset => deleteImage(asset.publicId).catch(() => {
    console.warn('Unable to remove an unused product image');
  })));
}

export async function loadProduct(req, res, next) {
  req.product = await Product.findOne({ _id: req.params.id, storeId: req.store._id,...(req.isLegacy&&req.method==='GET'?{hidden:{$ne:true}}:{}) }).select('+managedImages');
  if (!req.product) throw fail(404, 'Product not found');
  next();
}

export async function getAllProducts(req, res) {
  const filter = { storeId: req.store._id,...(req.isLegacy?{hidden:{$ne:true}}:{}) };
  if (typeof req.query.category === 'string') filter.category = req.query.category;
  res.json(await Product.find(filter).sort({ createdAt: -1 }));
}

function productFields(body, product, files) {
  if (!body || Object.keys(body).some(key => !editable.has(key))) throw fail(400, 'Invalid product fields');
  const { variants, existingImages, images, ...fields } = body;
  if ('returnRule' in fields) {
    try {
      fields.returnRule = productRule.parse(typeof fields.returnRule === 'string' ? JSON.parse(fields.returnRule) : fields.returnRule);
    } catch { throw fail(400, 'Check the product return options and use windows of 1–365 days.'); }
  }
  const numeric = value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  if ('basePrice' in fields && !numeric(fields.basePrice)) throw fail(400, 'Invalid base price');
  if (['name', 'category', 'description'].some(key => key in fields && typeof fields[key] !== 'string')) {
    throw fail(400, 'Product text fields must be strings');
  }
  if (variants !== undefined) {
    try { fields.variants = typeof variants === 'string' ? JSON.parse(variants) : variants; }
    catch { throw fail(400, 'Invalid variants JSON'); }
    if (!Array.isArray(fields.variants) || fields.variants.some(v => !v || typeof v !== 'object' || Array.isArray(v))) {
      throw fail(400, 'Invalid variants');
    }
    for (const variant of fields.variants) {
      // The multipart editor sends labels. Preserve inventory identity for unchanged options.
      const existing = product?.variants.find(row => row.color === variant.color);
      delete variant._id;
      if (existing) variant._id = existing._id;
      if (Array.isArray(variant.sizes)) for (const size of variant.sizes) {
        if (!size || typeof size !== 'object') continue;
        const original = existing?.sizes.find(row => row.size === size.size);
        delete size._id;
        if (original) size._id = original._id;
      }
      if (variant.sizes !== undefined && (!Array.isArray(variant.sizes) || variant.sizes.some(size =>
        !size || !numeric(size.price) || (size.stock !== undefined && !numeric(size.stock))))) {
        throw fail(400, 'Invalid variant price or stock');
      }
    }
  }

  const retained = existingImages === '[]' ? [] : existingImages ?? images;
  if (retained !== undefined) fields.images = Array.isArray(retained) ? retained : [retained];
  else if (files.some(f => f.fieldname === 'images')) fields.images = [];

  const allowed = new Set(product ? allImages(product) : []);
  for (const list of [fields.images, ...(fields.variants || []).map(v => v.images)]) {
    if (list !== undefined && (!Array.isArray(list) || list.some(url => !allowed.has(url)))) {
      throw fail(400, 'Only existing images of this product may be retained');
    }
  }
  return fields;
}

export async function writeProduct(req, res) {
  const previous = req.product;
  const storeId = req.store._id;
  const files = Object.values(req.files || {}).flat();
  const fields = productFields(req.body, previous, files);
  if('personalization' in fields)fields.personalization=await configureProduct(req,fields.personalization,previous);
  const draft = previous || new Product({ storeId });
  draft.set(fields);
  await draft.validate();

  const uploaded = [];
  let saved;
  let removed = [];
  try {
    for (const file of files) {
      const target = file.fieldname === 'images' ? draft : draft.variants[Number(file.fieldname.slice('variantImages_'.length))];
      if (!target) throw fail(400, 'Image variant does not exist');
      const asset = await uploadImage(file, storeId);
      uploaded.push(asset);
      target.images.push(asset.url);
    }
    const retained = new Set(allImages(draft));
    const priorAssets = previous?.managedImages || [];
    removed = priorAssets.filter(asset => !retained.has(asset.url));
    const managedImages = [...priorAssets.filter(asset => retained.has(asset.url)), ...uploaded];
    const changes = { ...fields, variants: draft.variants, images: draft.images, managedImages };
    if (previous) {
      // Concurrent edits cannot restore a reference to an image another edit removed.
      saved = await Product.findOneAndUpdate(
        { _id: draft._id, storeId, __v: draft.__v ?? null },
        { $set: changes, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true }
      );
      if (!saved) throw fail(409, 'Product changed. Reload before saving.');
    } else {
      saved = await insertProduct({ ...changes, storeId }, req.productLimit);
    }
  } catch (err) {
    await cleanup(uploaded, storeId);
    throw err;
  }
  await cleanup(removed, storeId);
  res.status(previous ? 200 : 201).json(saved);
}

export async function deleteProduct(req, res) {
  const product = await Product.findOneAndDelete({ _id: req.params.id, storeId: req.store._id }).select('+managedImages');
  if (!product) throw fail(404, 'Product not found');
  await cleanup(product.managedImages || [], req.store._id);
  res.json({ message: 'Product deleted' });
}
