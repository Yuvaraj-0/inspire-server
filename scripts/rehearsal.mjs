// Creates uniquely named throwaway databases only on the supplied loopback test port.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
const port = Number(process.env.RELEASE_TEST_PORT);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const temp = await mkdtemp(join(tmpdir(), 'inspire-drill-'));
const archive = join(temp, 'fixture.archive');
const fixture = 'inspire_drill_' + randomBytes(8).toString('hex'),
  restore = fixture + '_restore',
  rollback = fixture + '_rollback';
const local = 'mongodb://127.0.0.1:' + port + '/';
const uri = local + fixture;
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null',
  NODE_ENV: 'test',
  JWT_SECRET: randomUUID(),
  PLATFORM_MFA_KEY: randomUUID(),
  MONGODB_URI: uri,
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { User, Product, Store, Order } = mongoose.models;
let server;
try {
  await mongoose.connect(uri);
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const seller = await User.create({ email: 'fixture@drill.example.test' });
  const shop = await Store.create({ name: 'Release fixture', slug: 'drill-store', ownerId: seller.id });
  const items = await Product.insertMany(
    Array.from({ length: 100 }, (_, i) => ({
      storeId: shop.id,
      name: 'Test bag ' + i,
      category: 'bags',
      basePrice: 459,
    })),
  );
  await Order.insertMany(
    Array.from({ length: 500 }, (_, i) => ({
      storeId: shop.id,
      userId: seller.id,
      status: 'paid',
      paymentId: 'drill_' + i,
      paymentMethod: 'razorpay_test',
      totalAmount: 459,
    })),
  );
  // Simulate a pre-cutover backup, including one legacy product and paid order.
  await Product.collection.updateOne({ _id: items[1]._id }, { $unset: { storeId: 1 } });
  await Order.collection.updateOne({ paymentId: 'drill_25' }, { $unset: { storeId: 1 } });
  await promisify(execFile)('mongodump', ['--uri=' + uri, '--archive=' + archive, '--quiet']);
  const restoreArchive = (target) =>
    promisify(execFile)('mongorestore', [
      '--uri=' + local,
      '--archive=' + archive,
      '--nsFrom=' + fixture + '.*',
      '--nsTo=' + target + '.*',
      '--quiet',
    ]);
  await restoreArchive(restore);
  const backup = mongoose.connection.getClient().db(restore);
  for (const model of [User, Store, Order, Product]) {
    const restored = backup.collection(model.collection.name);
    assert.equal(await restored.countDocuments(), await model.countDocuments());
    assert.deepEqual(
      (await restored.indexes()).map((x) => x.name).sort(),
      (await model.collection.indexes()).map((x) => x.name).sort(),
    );
  }
  assert.ok(await backup.collection('orders').findOne({ paymentId: 'drill_25', userId: seller._id }));
  console.log('PASS backup and restore of synthetic records, indexes and payment reference');
  const migrate = async (flag) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL('./migrate-multitenant.js', import.meta.url)),
        '--owner-id=' + seller.id,
        '--slug=' + shop.slug,
        flag,
      ],
      { env: { ...process.env, MONGODB_URI: local + restore } },
    );
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(result.ownerId, seller.id);
    return result;
  };
  assert.deepEqual((await migrate('--dry-run')).before, { products: 1, orders: 1 });
  const run = await migrate('--execute');
  assert.equal(run.storeId, shop.id);
  assert.deepEqual(run.assigned, { products: 1, orders: 1 });
  assert.deepEqual((await migrate('--execute')).assigned, { products: 0, orders: 0 });
  assert.equal(await backup.collection('stores').countDocuments({ legacy: true, ownerId: seller._id }), 1);
  assert.equal(await backup.collection('products').countDocuments({ storeId: shop._id }), 100);
  assert.equal(await backup.collection('orders').countDocuments({ storeId: shop._id }), 500);
  assert.ok(
    await backup.collection('orders').findOne({ paymentId: 'drill_25', userId: seller._id, storeId: shop._id }),
  );
  console.log('PASS migration on restored copy, owner check, paid order and idempotent second execution');
  await restoreArchive(rollback);
  const prior = mongoose.connection.getClient().db(rollback);
  assert.equal(await prior.collection('products').countDocuments(), 100);
  assert.equal(await prior.collection('orders').countDocuments(), 500);
  assert.equal(await prior.collection('stores').countDocuments({ legacy: true }), 0);
  assert.equal(await prior.collection('products').countDocuments({ storeId: null }), 1);
  assert.ok(
    await prior.collection('orders').findOne({ storeId: null, userId: seller._id, paymentId: 'drill_25' }),
  );
  assert.equal(await backup.collection('orders').countDocuments({ storeId: null }), 0);
  console.log('PASS pre-write rollback to a separate restore without overwriting migrated records');
  await mongoose.connection
    .collection('products')
    .updateOne({ _id: items[1]._id }, { $set: { storeId: shop._id } });
  await mongoose.connection
    .collection('orders')
    .updateOne({ paymentId: 'drill_25' }, { $set: { storeId: shop._id } });
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = 'http://127.0.0.1:' + server.address().port,
    token = signToken(seller.id);
  for (const path of [
    '/api/public/drill-store',
    '/api/public/drill-store/checkout/quote',
    '/api/seller/overview',
  ]) {
    const durations = [];
    for (let i = 0; i < 5; i++)
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          const start = performance.now();
          const res = await fetch(base + path, {
            method: path.endsWith('quote') ? 'POST' : 'GET',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
            body: path.endsWith('quote')
              ? JSON.stringify({ items: [{ productId: items[0].id, quantity: 2 }] })
              : undefined,
          });
          await res.arrayBuffer();
          assert.equal(res.status, 200);
          durations.push(performance.now() - start);
        }),
      );
    durations.sort((a, b) => a - b);
    console.log(path, '25 requests at concurrency 5, p95', Math.round(durations[23]), 'ms');
  }
} finally {
  server?.close();
  if (mongoose.connection.name === fixture) {
    await mongoose.connection.getClient().db(rollback).dropDatabase();
    await mongoose.connection.getClient().db(restore).dropDatabase();
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
  await rm(temp, { recursive: true, force: true });
}
