import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import passport from 'passport';

const port = Number(process.env.RELEASE_TEST_PORT);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Supply a disposable local MongoDB port');
const db = 'mongodb://127.0.0.1:' + port + '/release_' + randomUUID().replaceAll('-', '');
const origin = 'http://localhost:8080';
Object.assign(process.env, {
  NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', MONGODB_URI: db, CLIENT_BASE_URL: origin,
  JWT_SECRET: randomUUID(), GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
  RAZOR_TEST_API_KEY: 'rzp_test_fixture', RAZOR_KEY_SECRET: randomUUID(), RAZOR_BASIC_PLAN_ID: '', RAZOR_WEBHOOK_SECRET: '',
});
const { app } = await import('../server.js');
const { getRazorpay } = await import('../routes/checkout.js');
const { User, Store, Order, Product, Cart } = mongoose.models;
const password = randomUUID();
let base, listener;
before(async () => {
  await mongoose.connect(db, { autoCreate: false, autoIndex: false });
  listener = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  base = 'http://127.0.0.1:' + listener.address().port;
});
after(async () => {
  if (listener) await new Promise(resolve => listener.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
const exec = promisify(execFile);
async function migrate(...args) {
  const script = fileURLToPath(new URL('../scripts/migrate-multitenant.js', import.meta.url));
  const { stdout } = await exec(process.execPath, [script, ...args], { env: {
    DOTENV_CONFIG_PATH: '/dev/null', MONGODB_URI: db,
  } });
  return JSON.parse(stdout.trim());
}
// Include timestamps, ordinary documents, collection names and every index.
async function snapshot() {
  const collections = await mongoose.connection.db.listCollections().toArray();
  const result = {};
  for (const { name } of collections.sort((a, b) => a.name.localeCompare(b.name))) {
    const collection = mongoose.connection.collection(name);
    result[name] = [await collection.indexes(), await collection.find().sort({ _id: 1 }).toArray()];
  }
  return result;
}
async function api(path, { method = 'GET', token, data, status = 200 } = {}) {
  const res = await fetch(base + path, { method, headers: {
    ...(token && { Authorization: 'Bearer ' + token }), 'Content-Type': 'application/json',
  }, body: data && JSON.stringify(data) });
  const body = await res.json();
  assert.equal(res.status, status, method + ' ' + path + ' ' + (body.error || ''));
  return body;
}

test('dry rehearsal, two executions, interrupted assignment recovery and migrated customer/admin workflows', async t => {
  const admin = await User.create({ email: 'admin@example.test', role: 'admin', password });
  const buyer = await User.create({ email: 'buyer@example.test', password });
  const other = await User.create({ email: 'other@example.test', password });
  const owner = '--owner-id=' + admin.id;
  const emptyStore = await snapshot();
  await migrate(owner);
  assert.deepEqual(await snapshot(), emptyStore);
  const second = await Store.create({ ownerId: other.id, name: 'Second Store', slug: 'second-store' });
  const oid = () => new mongoose.Types.ObjectId();
  const products = [0, 1, 2].map(i => ({ _id: oid(), name: 'Shirt ' + i, category: 'shirts', basePrice: 75,
    variants: [], images: [], ...(i === 2 ? { storeId: second._id } : {}) }));
  const orders = products.map((p, i) => ({ _id: oid(), userId: i === 2 ? other._id : buyer._id, status: 'paid',
    totalAmount: 75, paymentId: 'pay_fixture_' + i, razorpayOrderId: 'order_fixture_' + i,
    items: [{ productId: p._id, name: p.name, quantity: 1, price: 75 }], ...(i === 2 ? { storeId: second._id } : {}) }));
  await Product.collection.insertMany(products);
  await Order.collection.insertMany(orders);
  await Cart.create({ userId: buyer.id, items: orders[0].items });
  const pre = await snapshot();
  for (const args of [[], ['--dry-run']]) {
    const dry = await migrate(owner, ...args);
    assert.deepEqual(dry.before, { products: 2, orders: 2 });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(await snapshot(), pre);
  }
  for (const args of [['--execute'], ['--owner-id=' + oid(), '--execute'], [owner, '--slug=second-store', '--execute'],
    [owner, '--dry-run', '--execute']]) {
    await assert.rejects(() => migrate(...args));
    assert.deepEqual(await snapshot(), pre);
  }
  const first = await migrate(owner, '--execute');
  assert.deepEqual(first.assigned, first.before);
  assert.deepEqual(first.after, { products: 0, orders: 0 });
  const storeId = new mongoose.Types.ObjectId(first.storeId);
  const post = await snapshot();
  const rerun = await migrate(owner, '--execute');
  assert.deepEqual(rerun.assigned, { products: 0, orders: 0 });
  await assert.rejects(() => migrate('--owner-id=' + other.id, '--execute'));
  assert.deepEqual(await snapshot(), post);
  t.diagnostic('First execution assigned 2 products and 2 orders. Second execution assigned 0 and 0.');
  for (const [model, original] of [[Product, products], [Order, orders]]) {
    for (const [i, doc] of original.entries()) {
      assert.deepEqual(await model.collection.findOne({ _id: doc._id }), i === 2 ? doc : { ...doc, storeId });
    }
  }
  assert.deepEqual(post.users, pre.users);
  assert.deepEqual(post.carts, pre.carts);
  await Order.collection.updateOne({ _id: orders[0]._id }, { $unset: { storeId: '' } });
  assert.deepEqual((await migrate(owner, '--execute')).assigned, { products: 0, orders: 1 });
  assert.deepEqual(await snapshot(), post);

  const login = async email => (await api('/auth/login', { method: 'POST', data: { email, password } })).token;
  const token = await login(buyer.email), adminToken = await login(admin.email);
  const streamController = new AbortController();
  const stream = await fetch(base + '/admin/notifications', {
    headers: { Authorization: 'Bearer ' + adminToken }, signal: streamController.signal,
  });
  try {
    assert.equal(stream.status, 200);
    const contact = { firstName: 'Test', lastName: 'Buyer', email: buyer.email, message: 'Fixture contact' };
    await api('/contact', { method: 'POST', data: contact, status: 201 });
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    const { value } = await reader.read();
    assert.equal(JSON.parse(value.slice(6)).message, contact.message);
  } finally { streamController.abort(); }
  const productPath = '/api/seller/products/' + products[0]._id;
  for (const data of [{ basePrice: false }, { basePrice: -1 }, { variants: [{
    color: 'Green', colorHex: '#123456', sizes: [{ size: 'M', stock: 0.5, price: 1 }],
  }] }]) await api(productPath, { token: adminToken, method: 'PUT', data, status: 400 });
  assert.deepEqual(await Product.collection.findOne({ _id: products[0]._id }), { ...products[0], storeId });
  assert.equal((await api('/cart/' + buyer.id, { token })).items.length, 1);
  assert.equal((await api('/orders/my-orders', { token })).length, 2);
  assert.equal((await api('/products')).length, 2);
  assert.equal((await api('/orders', { token: adminToken })).length, 2);
  assert.equal((await api('/analytics')).totalProducts, 2);
  assert.equal((await api('/api/billing/me', { token: adminToken })).productCount, 2);
  const config = await api('/api/billing/subscribe', { token: adminToken, method: 'POST', data: {}, status: 503 });
  assert.match(config.error, /billing/i);
  await api('/orders/' + orders[0]._id + '/status', { method: 'PUT', token: adminToken, data: { status: 'processing' } });
  await api('/cart/add', { token, method: 'POST', data: { ...orders[0].items[0], quantity: -1 }, status: 400 });
  const items = [{ productId: products[0]._id, quantity: 2 }];
  await api('/checkout', { token, method: 'POST', data: { items, addressDetails: { phone1: 123 } }, status: 400 });
  getRazorpay().orders.create = async opts => ({ ...opts, id: 'fixture_checkout' });
  const checkout = await api('/checkout', { method: 'POST', token, data: { items } });
  assert.equal(checkout.amount, 15000);
  const payment = { razorpay_order_id: checkout.id, razorpay_payment_id: 'fixture_payment',
    razorpay_signature: createHmac('sha256', process.env.RAZOR_KEY_SECRET).update(checkout.id + '|fixture_payment').digest('hex') };
  getRazorpay().payments.fetch = async id => ({id,status:'captured',currency:'INR',order_id:checkout.id,amount:checkout.amount});
  const paid = await api('/verify-payment', { method: 'POST', token, data: payment });
  assert.equal(paid.order.storeId, first.storeId);
  assert.equal((await api('/orders/my-orders', { token })).length, 3);
  assert.equal((await api('/cart/' + buyer.id, { token })).items.length, 0);
});

test('exact CORS, preflight, Helmet and sanitized JSON errors', async () => {
  const request = (origin, method = 'GET') => fetch(base, { method, headers: {
    Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization',
  } });
  const ok = await request(origin);
  assert.equal(ok.headers.get('access-control-allow-origin'), origin);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  const preflight = await request(origin, 'OPTIONS');
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/i);
  const denied = await request(origin + '.example.test', 'OPTIONS');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const malformed = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'private-fixture' });
  assert.deepEqual(await malformed.json(), { error: 'Invalid request' });
  await api('/admin/notifications', { status: 401 });
});

test('Google state and redirect, existing and new accounts, per-route retry headers', async t => {
  const saved = process.env.PUBLIC_STOREFRONT_URL;
  const shopping = 'https://storefront.example.org';
  process.env.PUBLIC_STOREFRONT_URL = shopping;
  t.after(() => {
    if (saved === undefined) delete process.env.PUBLIC_STOREFRONT_URL;
    else process.env.PUBLIC_STOREFRONT_URL = saved;
  });
  const strategy = passport._strategy('google');
  let googleId = randomUUID();
  let email = 'google@example.test';
  strategy._oauth2.getOAuthAccessToken = (_code, _options, cb) => cb(null, 'synthetic', null, {});
  strategy.userProfile = (_token, cb) => cb(null, { id: googleId, emails: [{ value: email, verified: true }] });
  const redirect = (route, headers) => fetch(base + route, { redirect: 'manual', headers });
  assert.match((await redirect('/auth/google/callback?state=invalid')).headers.get('location'), /error=google_failed/);
  for (const existing of [false, true]) {
    if (existing) { email = 'buyer@example.test'; googleId = randomUUID(); }
    const count = await User.countDocuments();
    const start = await redirect(existing ? '/auth/google?site=storefront' : '/auth/google?site=https://bad.example.org');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const end = await redirect('/auth/google/callback?code=synthetic&state=' + state, { Cookie: cookie });
    const target = new URL(end.headers.get('location'));
    assert.equal(target.origin, existing ? shopping : origin);
    assert.equal(target.search, '');
    const token = new URLSearchParams(target.hash.slice(1)).get('token');
    assert.equal((await api('/auth/me', { token })).email, email);
    assert.equal(await User.countDocuments(), count + (existing ? 0 : 1));
    if (!existing) {
      const result = await api('/auth/login', { method: 'POST', data: { email, password }, status: 401 });
      assert.match(result.error, /Google/);
    }
  }
  for (const route of ['/auth/login', '/auth/register', '/auth/google', '/auth/google/callback']) {
    let response;
    for (let i = 0; i < 25; i++) {
      response = await fetch(base + route, { method: route.includes('google') ? 'GET' : 'POST', redirect: 'manual' });
      if (response.status === 429) break;
    }
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.equal(typeof (await response.json()).error, 'string');
  }
});
