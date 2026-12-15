import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Store from '../models/Store.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';

class PreflightError extends Error {}
async function migrate() {
  const { values } = (await import('node:util')).parseArgs({ options: {
    execute: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    'owner-id': { type: 'string' }, 'owner-email': { type: 'string' },
    slug: { type: 'string' }, 'store-name': { type: 'string' },
  } });
  const ownerId = values['owner-id'];
  const email = values['owner-email']?.trim().toLowerCase();
  if (!!ownerId === !!email || (ownerId && !mongoose.isObjectIdOrHexString(ownerId))) {
    throw new PreflightError('Specify one valid --owner-id or --owner-email');
  }
  if (values.execute && values['dry-run']) throw new PreflightError('Choose execute or dry-run');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  const owner = await User.findOne(ownerId ? { _id: ownerId } : { email });
  if (!owner) throw new PreflightError('Owner not found');
  const legacy = await Store.findOne({ legacy: true });
  if (legacy && !legacy.ownerId.equals(owner._id)) throw new PreflightError('Legacy store belongs to another owner');
  let store = await Store.findOne({ ownerId: owner._id });
  const slug = (values.slug ?? store?.slug ?? 'my-store').trim().toLowerCase();
  if (store && store.slug !== slug) throw new PreflightError('Slug differs from the existing owner store');
  if (!store && await Store.exists({ slug })) throw new PreflightError('Requested slug already belongs to another store');
  if (!store) store = new Store({ ownerId: owner._id, legacy: true, name: values['store-name'] || 'My Store', slug });
  await store.validate();
  const unassigned = { storeId: null }; // MongoDB matches both null and missing.
  const counts = async () => ({
    products: await Product.countDocuments(unassigned), orders: await Order.countDocuments(unassigned),
  });
  const before = await counts();
  const summary = { dryRun: !values.execute, ownerId: owner.id, slug, before };
  if (values.execute) {
    await Promise.all([Store, Product, Order].map(model => model.createIndexes()));
    if (store.isNew) await store.save();
    else if (!store.legacy) await Store.updateOne({ _id: store._id }, { $set: { legacy: true } });
    const assign = async model => (await model.updateMany(unassigned, { $set: { storeId: store._id } },
      { overwriteImmutable: true, timestamps: false })).modifiedCount;
    summary.storeId = store.id;
    summary.assigned = { products: await assign(Product), orders: await assign(Order) };
    summary.after = await counts();
  }
  console.log(JSON.stringify(summary));
}

try { await migrate(); }
catch (error) {
  console.error(error instanceof PreflightError ? error.message : 'Migration failed. Verify arguments, database access, store settings and indexes.');
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
