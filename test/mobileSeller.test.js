import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';

Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'development',
  JWT_SECRET: randomUUID(), GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture' });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { persistOrder } = await import('../services/inventory.js');
const { alerts } = await import('../services/orderAlerts.js');
const { issueTicket } = await import('../services/mobileLogin.js');
const { User, Store, Order } = mongoose.models;
const path = '/api/seller/mobile/alerts';
let server, api, owner, store, seller, other;
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/mobile_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  api = 'http://127.0.0.1:' + server.address().port;
  owner = await User.create({ email: 'owner@example.test' });
  const second = await User.create({ email: 'second@example.test' });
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

async function call(url, token, status = 200, body) {
  const response = await fetch(api + url, {
    method: body ? url === path + '/read' ? 'PUT' : 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    signal: AbortSignal.timeout(5500), body: JSON.stringify(body),
  });
  assert.equal(response.status, status);
  return response.json();
}

test('native CORS is limited to account and store operations, with no ambient cookies', async () => {
  for (const origin of ['https://localhost', 'capacitor://localhost']) {
    for (const url of [path, '/api/seller/preferences', '/auth/login', '/auth/mobile/exchange', '/api/store/me', '/api/billing/plans']) {
      const res = await fetch(api + url, {method:'OPTIONS', headers: {origin,'Access-Control-Request-Method':'GET'}});
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
      assert.equal(res.headers.get('access-control-allow-credentials'), null);
    }
    const banners = api + '/api/public/first-shop/premium/campaigns';
    const preflight = await fetch(banners, { method:'OPTIONS', headers:{origin,'Access-Control-Request-Method':'GET'} });
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET');
    assert.equal((await fetch(banners, {headers:{origin}})).headers.get('access-control-allow-origin'), origin);
    assert.equal((await fetch(banners, {method:'POST',headers:{origin}})).status, 403);
    assert.equal((await fetch(banners + '/other', {headers:{origin}})).status, 403);
    assert.equal((await fetch(api + '/api/super-admin', { headers: { origin } })).status, 403);
  }
  await call(path, null, 401);
  await call(path + '?storeId=' + store.id, other, 400);
  await call(path + '?after=invalid', seller, 400);
});

test('one committed order wakes only its seller and retries never duplicate alerts', async () => {
  const waiting = call(path + '?after=none', seller);
  for (let i = 0; i < 100 && !alerts.listenerCount(store.id); i++) await delay(10);
  assert.equal(alerts.listenerCount(store.id), 1);
  const data = { storeId: store._id, checkoutRequestId: randomUUID(), paymentMethod: 'cod',
    checkoutType: 'guest', userId: null, totalAmount: 525, items: [{ name: 'Test shirt', quantity: 1 }],
    address: { name: 'Buyer', phone1: '55555' } };
  let count = 0;
  const record = () => count++;
  alerts.on(store.id, record);
  try {
    await assert.rejects(persistOrder({ ...data, totalAmount: undefined }));
    assert.equal(count, 0);
    const { order } = await persistOrder(data);
    assert.equal(order.toJSON().sellerUnread, undefined);
    assert.equal((await persistOrder(data)).created, false);
    assert.equal(count, 1);
    const inbox = await waiting;
    assert.equal(inbox.unread, 1);
    assert.deepEqual(inbox.orders, [{ id: order.id, createdAt: order.createdAt.toISOString(), amount: 525, unread: true, test: false }]);
    assert.deepEqual(await call(path, other), { unread: 0, orders: [] });
    await call(path + '/read', other, 200, { ids: [order.id] });
    await call(path + '/read', other, 404, { through: order.id });
    assert.equal((await call(path, seller)).unread, 1);
    await call(path + '/read', seller, 200, { ids: [order.id] });
    const saved = await Order.findById(order.id);
    assert.equal(saved.status, 'pending');
    assert.equal(+saved.updatedAt, +order.updatedAt);
    assert.equal((await call(path, seller)).unread, 0);
    await persistOrder({ ...data, paymentMethod: 'razorpay_test', checkoutRequestId: randomUUID() });
    const next = await call(path + '?after=' + order.id, seller);
    assert.equal(next.orders[0].test, true);
    await call(path + '/read', seller, 200, { through: order.id });
    assert.equal((await call(path, seller)).unread, 1);
    await call(path + '/read', seller, 200, { through: next.orders[0].id });
    assert.equal((await call(path, seller)).unread, 0);
  } finally { alerts.off(store.id, record); }
  assert.equal(alerts.listenerCount(store.id), 0);
});

test('Google handoff binds a short-lived code to one verifier and a single session', async () => {
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const redirect = await fetch(api + '/auth/google?mobile=' + challenge, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  const state = new URL(redirect.headers.get('location')).searchParams.get('state');
  assert.ok(state.startsWith('mobile-' + challenge + '-'));
  const url = new URL(await issueTicket(owner, challenge));
  assert.equal(url.protocol, 'techvstoreseller:');
  assert.deepEqual([...url.searchParams.keys()], ['code']);
  const code = url.searchParams.get('code');
  const exchange = '/auth/mobile/exchange';
  await call(exchange, null, 401, { code, verifier: '0'.repeat(64) });
  const session = await call(exchange, null, 200, { code, verifier });
  assert.equal((await call('/auth/me', session.token)).id, owner.id);
  await call(exchange, null, 401, { code, verifier });
  const revoked = new URL(await issueTicket(owner, challenge)).searchParams.get('code');
  await User.updateOne({ _id: owner.id }, { $inc: { sessionVersion: 1 } });
  await call(exchange, null, 401, { code: revoked, verifier });
});
