// RELEASE_TEST_PORT=<disposable MongoDB port> node --test test/sellerTools.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null',
  JWT_SECRET: randomUUID(),
  GOOGLE_OAUTH_CLIENT_ID: 'fixture',
  GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
  NODE_ENV: 'development',
  DEV_PLAN_SWITCHING: 'true',
  SELLER_SUPPORT_EMAIL: 'developer@example.test',
  SELLER_SUPPORT_WHATSAPP: '+1 202-555-0119',
  SELLER_SUPPORT_PHONE: '+1 (202) 555-0118',
  SELLER_SUPPORT_WHATSAPP_USERNAME: '@developer.test',
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { Store, Product, User, Coupon, Campaign } = mongoose.models;
let listener, seller, second, admin, store, other;
async function call(path, token, method = 'GET', body, expected = 200) {
  const response = await fetch('http://127.0.0.1:' + listener.address().port + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(
    response.status,
    expected,
    method + ' ' + path + ' returned ' + response.status + ' ' + (json.error || ''),
  );
  if (expected >= 400) assert.equal(typeof json.error, 'string');
  return json;
}
const support = '/api/seller/support',
  categories = '/api/seller/categories';
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/seller_tools_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  listener = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const a = await User.create({ email: 'seller@example.test' }),
    b = await User.create({ email: 'other@example.test', googleId: 'fixture' });
  seller = signToken(a.id);
  second = signToken(b.id);
  admin = signToken((await User.create({ email: 'admin@example.test', role: 'admin' })).id);
  store = await Store.create({ ownerId: a.id, name: 'First Shop', slug: 'first-shop' });
  other = await Store.create({ ownerId: b.id, name: 'Another Shop', slug: 'another-shop' });
});
after(async () => {
  if (listener) await new Promise((resolve) => listener.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
test('a database error is retryable and does not invalidate the seller session', async (t) => {
  const failure = t.mock.method(User, 'findById', () => ({
    select: async () => { throw Error('database unavailable'); },
  }));
  await call('/auth/me', seller, 'GET', undefined, 500);
  failure.mock.restore();
  await call('/auth/me', seller);
  await call('/auth/me', 'invalid', 'GET', undefined, 401);
});

test('both tools require the signed-in store owner', async () => {
  for (const path of [support, categories]) {
    await call(path, null, 'GET', undefined, 401);
    await call(path, admin, 'GET', undefined, 404);
    await call(path, seller, 'POST', { storeId: other.id }, 400);
  }
});
test('plan controls returned channels, including after downgrade and with invalid settings', async () => {
  const email = 'developer@example.test',
    whatsapp = '12025550119',
    whatsappUsername = 'developer.test',
    phone = '12025550118';
  for (const [plan, channels] of [
    ['free', { email }],
    ['basic', { email, whatsapp, whatsappUsername }],
    ['premium', { email, whatsapp, whatsappUsername, phone }],
    ['free', { email }],
  ]) {
    await Store.updateOne({ _id: store.id }, { developmentPlan: plan });
    assert.deepEqual(await call(support, seller), { plan, channels });
    assert.deepEqual((await call(support, second)).channels, { email });
    const name = plan + ' category';
    assert.deepEqual(await call(categories, seller, 'POST', { name }, 201), [{ name, count: 0 }]);
    assert.deepEqual(await call(categories, seller, 'DELETE', { name }), []);
  }
  process.env.SELLER_SUPPORT_EMAIL = 'not-an-email';
  delete process.env.SELLER_SUPPORT_WHATSAPP;
  process.env.SELLER_SUPPORT_PHONE = 'javascript:foo';
  await Store.updateOne({ _id: store.id }, { developmentPlan: 'premium' });
  assert.deepEqual((await call(support, seller)).channels, { email: null, whatsapp: null, phone: null });
  await Store.updateOne({ _id: store.id }, { developmentPlan: 'free' });
});
test('inbox uses the authenticated identity and is private to admins', async () => {
  for (const body of [
    { message: ' ' },
    { message: 'x'.repeat(1501) },
    { email: 'wrong@example.test', message: 'help' },
  ])
    await call(support, seller, 'POST', body, 400);
  await call(support, seller, 'POST', { message: ' Broken link ' }, 201);
  await call('/contact/messages', seller, 'GET', undefined, 403);
  const inbox = await call('/contact/messages', admin);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].message, '/s/first-shop — Broken link');
  assert.equal(inbox[0].email, 'seller@example.test');
  assert.equal(inbox[0].lastName, 'First Shop');
});
test('categories include existing products and rename only this store’s products', async (t) => {
  const fields = { category: 'Tops', name: 'Item', basePrice: 20 };
  await Product.insertMany([store, store, other].map(({ id }) => ({ ...fields, storeId: id })));
  const tops = { name: 'tops', count: 2 };
  assert.deepEqual(await call(categories, seller), [tops]);
  await call(categories, seller, 'POST', { name: '  ' }, 400);
  await call(categories, seller, 'POST', { name: ' TOPS ' }, 409);
  await call(categories, seller, 'POST', { name: ' Bags ' }, 201);
  assert.deepEqual(await call(categories, seller), [{ name: 'bags', count: 0 }, tops]);
  assert.deepEqual(await call(categories, second), [{ name: 'tops', count: 1 }]);
  await call(categories, second, 'PUT', { previousName: 'bags', name: 'shoes' }, 404);
  await call(categories, seller, 'DELETE', { name: 'tops' }, 409);
  await call(categories, seller, 'PUT', { previousName: 'tops', name: 'bags' }, 409);
  const failure = t.mock.method(Product, 'updateMany', async () => {
    throw Error('Write unavailable');
  });
  await call(categories, seller, 'PUT', { previousName: 'tops', name: 'Tees' }, 500);
  failure.mock.restore();
  assert.deepEqual(await call(categories, seller), [{ name: 'bags', count: 0 }, tops]);
  await call(categories, seller, 'PUT', { previousName: 'tops', name: 'Tees' });
  assert.equal(await Product.countDocuments({ storeId: store.id, category: 'tees' }), 2);
  assert.equal(await Product.countDocuments({ storeId: other.id, category: 'tops' }), 1);
  await call(categories, seller, 'DELETE', { name: 'bags' });
  assert.deepEqual(await call(categories, seller), [{ name: 'tees', count: 2 }]);
  assert.equal((await Store.findById(store.id).lean()).sellerCategories, undefined);
});
test('references from storefronts, coupons and campaigns protect linked categories', async () => {
  await call(categories, seller, 'POST', { name: 'gifts' }, 201);
  const rename = () => call(categories, seller, 'PUT', { previousName: 'gifts', name: 'presents' }, 409);
  const coupon = await Coupon.create({ storeId: store.id, code: 'GIFT', categories: ['gifts'] });
  await rename();
  await coupon.deleteOne();
  const campaign = await Campaign.create({ storeId: store.id, destination: '/products?category=gifts' });
  await rename();
  await campaign.deleteOne();
  const content = mongoose.models.StoreContent.collection;
  await content.insertOne({
    storeId: store._id,
    published: { homepage: { featuredCategorySections: [{ category: 'gifts' }] } },
  });
  await rename();
  await call(categories, seller, 'DELETE', { name: 'gifts' }, 409);
  await content.deleteOne({ storeId: store._id });
  await call(categories, seller, 'DELETE', { name: 'gifts' });
});
