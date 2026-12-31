import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { generateVAPIDKeys, generateRequestDetails } from 'web-push';
import mongoose from 'mongoose';

const vapid = generateVAPIDKeys();
Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'development',
  JWT_SECRET: randomUUID(), GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
  VAPID_SUBJECT: 'mailto:alerts@example.test', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { persistOrder } = await import('../services/inventory.js');
const { pushNewOrder, pushTransport } = await import('../services/sellerPush.js');
const { User, Store, SellerPush } = mongoose.models;
let server, url, seller, other, store, owner;
const sent = [];
pushTransport.send = async (sub, payload, options) => {
  // Exercise the real library's encryption/signing, never contact a provider.
  const details = generateRequestDetails(sub, payload, options);
  assert.ok(details.body.length && !details.body.includes(payload));
  sent.push({ endpoint: sub.endpoint, data: JSON.parse(payload) });
};
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536 && ![27017, 27288].includes(port));
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/sellerpush_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  url = 'http://127.0.0.1:' + server.address().port + '/api/seller/mobile/push';
  owner = await User.create({ email: 'one@example.test' });
  const second = await User.create({ email: 'two@example.test' });
  seller = signToken(owner.id);
  other = signToken(second.id);
  store = await Store.create({ ownerId: owner.id, name: 'First Shop', slug: 'first-shop' });
  await Store.create({ ownerId: second.id, name: 'Second Shop', slug: 'second-shop' });
});
after(async () => {
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

async function call(token, status, body, method = body ? 'PUT' : 'GET') {
  const response = await fetch(url, { method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status);
  return response.json();
}
function device(host = 'fcm.googleapis.com') {
  return { device: randomUUID(), publicKey: vapid.publicKey, subscription: {
    endpoint: 'https://' + host + '/push/' + randomUUID(),
    keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
  } };
}

test('push setup requires seller login, valid provider subscription and configured keys', async () => {
  const originalMode = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'staging';
    const check = async () => (await fetch(new URL('/health/ready', url))).json();
    assert.deepEqual(await check(), { ok: true, sellerPushConfigured: true });
    process.env.VAPID_PRIVATE_KEY = '';
    assert.deepEqual(await check(), { ok: true, sellerPushConfigured: false });
  } finally {
    process.env.NODE_ENV = originalMode;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  }
  await call(null, 401);
  assert.deepEqual(await call(seller, 200), { publicKey: vapid.publicKey });
  for (const host of ['127.0.0.1', 'web.push.apple.com.example.org', 'fcm.googleapis.com@localhost', 'web.push.apple.com:8000']) {
    await call(seller, 400, device(host));
  }
  await call(seller, 400, { ...device(), storeId: store.id });
  await call(seller, 400, { ...device(), subscription: {} });
  const bad = device();
  bad.subscription.keys.p256dh = 'x'.repeat(87);
  await call(seller, 400, bad);
  process.env.VAPID_PRIVATE_KEY = '';
  try {
    assert.deepEqual(await call(seller, 200), { publicKey: null });
    await call(seller, 503, device());
  } finally { process.env.VAPID_PRIVATE_KEY = vapid.privateKey; }
  assert.equal(await SellerPush.countDocuments(), 0);
});

test('only committed new orders notify the owner, with no buyer data or duplicate sends', async () => {
  const first = device('web.push.apple.com');
  const second = device();
  await call(seller, 200, first);
  await call(seller, 200, first);
  await call(other, 200, second);
  await call(other, 409, { ...first, device: randomUUID() });
  await call(other, 200, { device: first.device }, 'DELETE');
  assert.equal(await SellerPush.countDocuments(), 2);
  const fields = { storeId: store._id, checkoutRequestId: randomUUID(), paymentMethod: 'cod',
    userId: null, checkoutType: 'guest', items: [{ name: 'Item', quantity: 1 }],
    address: { name: 'Test buyer', phone1: '55555' } };
  await assert.rejects(persistOrder(fields));
  const { order } = await persistOrder({ ...fields, totalAmount: 400 });
  assert.equal((await persistOrder({ ...fields, totalAmount: 400 })).created, false);
  for (let i = 0; !sent.length && i < 100; i++) await delay(20);
  assert.deepEqual(sent, [{ endpoint: first.subscription.endpoint, data: { order: order.id, test: false, device: first.device } }]);
  await call(seller, 200, { device: first.device }, 'DELETE');
  await pushNewOrder(order);
  assert.equal(sent.length, 1);
  assert.equal(await SellerPush.countDocuments(), 1);
});

test('expired, suspended and revoked sessions stop sending and gone endpoints are pruned', async () => {
  const sub = device();
  const order = { storeId: store._id, _id: new mongoose.Types.ObjectId(), paymentMethod: 'razorpay_test' };
  await call(seller, 200, sub);
  await SellerPush.updateOne({ device: sub.device }, { expiresAt: new Date(0) });
  await pushNewOrder(order);
  await call(seller, 200, sub);
  await User.updateOne({ _id: owner._id }, { suspended: true });
  await pushNewOrder(order);
  await User.updateOne({ _id: owner._id }, { suspended: false, sessionVersion: 1 });
  await pushNewOrder(order);
  assert.equal(sent.length, 1);
  await call(signToken(owner.id, 1), 200, sub);
  await pushNewOrder(order);
  assert.equal(sent[1].data.test, true);
  pushTransport.send = async () => { throw Object.assign(new Error(), { statusCode: 410 }); };
  await pushNewOrder(order);
  assert.equal(await SellerPush.countDocuments({ device: sub.device }), 0);
});
