import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHmac } from 'node:crypto';
import mongoose from 'mongoose';
import { partnerConfig } from '../config/partner.js';

const secret = randomUUID(), webhook = randomUUID();
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'development', JWT_SECRET: randomUUID(),
  API_ORIGIN: 'https://api.example.test', CLIENT_BASE_URL: 'https://shop.example.test',
  RAZORPAY_PARTNER_MODE: 'test', RAZORPAY_PARTNER_CLIENT_ID: 'testClient',
  RAZORPAY_PARTNER_CLIENT_SECRET: secret, RAZORPAY_PARTNER_WEBHOOK_SECRET: webhook,
  RAZORPAY_PARTNER_TOKEN_KEY: randomBytes(32).toString('base64'),
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { renewPartners } = await import('../premium/razorpayPartner.js');
const { Ledger } = await import('../platform/models.js');
const { User, Store, Product, Order, RazorpayMerchant: Link, RazorpayAuthorization: Pending } = mongoose.models;
const apiFetch = global.fetch;
const seller = '/api/seller/premium/payments', disconnect = '/api/seller/razorpay';
const hook = '/api/merchant/razorpay/webhook';
let server, url, a, b, alpha, beta, product;
const delivery = {
  name: 'Customer', email: 'customer@example.test', address: 'Main Street', city: 'Madurai',
  state: 'Tamil Nadu', phone: '9876543210', pincode: '625001',
};
const sign = (key, text) => createHmac('sha256', key).update(text).digest('hex');
const calls = [];
let merchant = 'acc_Alpha', charge, mode = 'test', refresh = 0, revokeFailure = false;
const tokens = () => ({
  public_token: 'rzp_' + mode + '_oauth_' + merchant, token_type: 'Bearer', expires_in: 7862400,
  access_token: 'private-' + merchant + refresh, refresh_token: 'renew-' + merchant + refresh,
});
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/partner_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  server = await new Promise(resolve => {
    const http = app.listen(0, '127.0.0.1', () => resolve(http));
  });
  url = 'http://127.0.0.1:' + server.address().port;
  [a, b] = await User.create([{ email: 'a@example.test' }, { email: 'b@example.test' }]);
  [alpha, beta] = await Store.create([
    { ownerId: a.id, slug: 'alpha', name: 'Alpha', manualPlan: 'premium' },
    { ownerId: b.id, slug: 'beta', name: 'Beta', manualPlan: 'basic' },
  ]);
  product = await Product.create({
    storeId: alpha.id, name: 'Shirt', category: 'clothes', basePrice: 350,
    variants: [{ color: 'Red', colorHex: '#ff0000', sizes: [{ size: 'M', price: 150, stock: 5 }] }],
  });
  // Every provider operation stays in process. Only the mounted local Express API uses a real socket.
  global.fetch = async (endpoint, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ endpoint, body, bearer: options.headers.Authorization });
    if (endpoint === 'https://auth.razorpay.com/token') {
      if (body.client_secret !== secret) return Response.json({}, { status: 401 });
      if (body.grant_type === 'refresh_token') {
        if (body.refresh_token !== tokens().refresh_token) return Response.json({}, { status: 400 });
        refresh++;
        return Response.json(tokens());
      }
      if (body.code !== 'private-code' || body.redirect_uri !== partnerConfig().redirect || body.mode !== mode)
        return Response.json({}, { status: 400 });
      return Response.json({ ...tokens(), razorpay_account_id: merchant });
    }
    if (endpoint === 'https://auth.razorpay.com/revoke') {
      if (revokeFailure) return Response.json({ error: 'invalid_client' }, { status: 400 });
      return Response.json({ message: 'Token Revoked' });
    }
    if (options.headers.Authorization !== 'Bearer ' + tokens().access_token) return Response.json({}, { status: 401 });
    if (endpoint === 'https://api.razorpay.com/v1/orders')
      return Response.json({ ...body, id: 'order_' + mode });
    if (endpoint === 'https://api.razorpay.com/v1/payments/pay_123') return Response.json(charge);
    if (endpoint === 'https://api.razorpay.com/v1/refunds/rfnd_123') return Response.json(refund);
    throw Error('Unexpected provider request');
  };
});
after(async () => {
  global.fetch = apiFetch;
  server?.close();
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
async function call(path, user, body, expected = 200, method = body ? 'POST' : 'GET', extra = {}) {
  const res = await apiFetch(url + path, {
    method, redirect: 'manual', body: body ? JSON.stringify(body) : undefined,
    headers: { 'Content-Type': 'application/json', ...(user && { authorization: 'Bearer ' + signToken(user.id) }), ...extra },
  });
  assert.equal(res.status, expected, method + ' ' + path.split('?')[0] + ' returned ' + res.status);
  if (expected === 303) return res.headers.get('location');
  const text = await res.text();
  assert.ok(!['private-', 'renew-', secret, webhook].some(value => text.includes(value)));
  return JSON.parse(text);
}
const callback = (state, fields = 'code=private-code') =>
  call('/api/merchant/razorpay/callback?state=' + state + '&' + fields, null, null, 303);
async function start(user) {
  const result = await call(seller + '/razorpay/start', user, {});
  const auth = new URL(result.url);
  assert.equal(auth.origin + auth.pathname, 'https://auth.razorpay.com/authorize');
  assert.equal(auth.searchParams.get('scope'), 'read_write');
  assert.equal(auth.searchParams.get('redirect_uri'), partnerConfig().redirect);
  return auth.searchParams.get('state');
}
async function authorize(user) {
  const state = await start(user);
  const location = await callback(state);
  assert.match(location, /^https:\/\/shop\.example\.test\/dashboard\/payments#razorpay=[a-f0-9]{64}$/);
  return { state, ticket: location.split('=')[1] };
}
const finish = (user, body, expected) => call(seller + '/razorpay/finish', user, body, expected);
const notify = (event, expected = 200, key = webhook) =>
  call(hook, null, event, expected, 'POST', { 'x-razorpay-signature': sign(key, JSON.stringify(event)) });
const refund = { id: 'rfnd_123', payment_id: 'pay_123', amount: 500, currency: 'INR', status: 'processed',
  created_at: Math.floor(Date.now() / 1000) };

test('configuration prevents live keys in staging, test in production, or reused secrets', () => {
  assert.throws(() => partnerConfig({ ...process.env, RAZORPAY_PARTNER_MODE: 'live' }));
  assert.throws(() => partnerConfig({ ...process.env, NODE_ENV: 'production' }));
  assert.throws(() => partnerConfig({ ...process.env, RAZORPAY_PARTNER_WEBHOOK_SECRET: secret }));
  assert.equal(partnerConfig({}), null);
});
test('Premium and one-time OAuth grants are enforced, including stolen tickets, denial and expiry', async () => {
  await call(seller + '/razorpay/start', null, {}, 401);
  await call(seller + '/razorpay/start', b, {}, 403);
  await call(seller + '/razorpay/start', a, { storeId: beta.id }, 400);
  await Store.updateOne({ _id: beta.id }, { manualPlan: 'premium' });
  assert.match(await callback(await start(a), 'error=access_denied'), /cancelled$/);
  const expired = await start(a);
  await Pending.updateOne({ storeId: alpha.id }, { expires: new Date(0) });
  assert.match(await callback(expired), /invalid$/);
  const grant = await authorize(a);
  assert.match(await callback(grant.state), /invalid$/);
  await finish(b, grant, 409);
  await finish(a, { ...grant, state: 'f'.repeat(64) }, 409);
  assert.equal(calls.length, 0);
  await finish(a, grant);
  await finish(a, grant, 409);
  const link = await Link.findOne({ storeId: alpha.id }).select('+sealed');
  assert.ok(link.sealed && !JSON.stringify(link).includes('private-'));
  assert.equal(link.enabled, false);
  await finish(b, await authorize(b), 409);
  merchant = 'acc_Beta';
  await finish(b, await authorize(b));
  assert.equal((await call(seller, b)).partner.merchant, merchant);
  merchant = 'acc_Alpha';
  await call(seller, a, { online: true, merchant: 'acc_Beta', mode: 'razorpay_test' }, 409, 'PUT');
  await Link.updateOne({ storeId: alpha.id }, { expires: new Date(0) });
  await renewPartners();
  assert.equal(refresh, 1);
  revokeFailure = true;
  await call(disconnect, b, null, 502, 'DELETE');
  assert.equal((await call(disconnect, b)).linked, true);
  revokeFailure = false;
  await call(disconnect, b, null, 200, 'DELETE');
  assert.equal((await call(disconnect, a)).linked, true);
});
for (const env of ['test', 'live']) test(env + ' checkout verifies merchant capture, webhook races, refunds and disconnect', async () => {
  if (env === 'live') {
    process.env.NODE_ENV = 'production';
    process.env.RAZORPAY_PARTNER_MODE = mode = 'live';
    await finish(a, await authorize(a));
  }
  const method = env === 'live' ? 'razorpay' : 'razorpay_test';
  const root = '/api/public/alpha';
  const items = [{ productId: product.id, color: 'Red', size: 'M', quantity: 1 }];
  const { quoteId } = await call(root + '/checkout/quote', null, { items });
  const requestId = randomUUID();
  const input = { requestId, delivery, items, quoteId, amount: 1, mode: method };
  const path = root + '/premium/payments';
  await call(path, null, input, 403);
  await call(seller, a, { online: true, mode: method, merchant }, 200, 'PUT');
  assert.equal((await call(root + '/website')).features.online, method);
  await call(path, null, { ...input, mode: 'simulation' }, 409);
  const intent = await call(path, null, input);
  assert.equal(intent.amount, 15000);
  assert.equal(intent.key, tokens().public_token);
  assert.equal(intent.reference, 'order_' + env);
  assert.equal((await call(path, null, input)).intent, intent.intent);
  assert.equal(calls.filter(x => x.endpoint.endsWith('/orders')).length, env === 'test' ? 1 : 2);
  await call(disconnect, a, null, 409, 'DELETE');
  charge = { id: 'pay_123', order_id: intent.reference, amount: 15000, status: 'captured', currency: 'INR' };
  const event = { event: 'payment.captured', account_id: merchant, payload: { payment: { entity: charge } } };
  await notify(event, 400, secret);
  await notify({ ...event, account_id: 'acc_Missing' }, 403);
  const confirm = root + '/confirm-payment/' + intent.intent;
  const answer = { requestId, payment: charge.id, signature: sign(secret, intent.reference + '|' + charge.id) };
  await call(confirm, null, { ...answer, signature: 'x' }, 400);
  await call('/api/public/beta/confirm-payment/' + intent.intent, null, answer, 404);
  charge.amount = 1;
  await call(confirm, null, answer, 409);
  charge.amount = intent.amount;
  await Store.updateOne({ _id: alpha.id }, { manualPlan: 'free' });
  await call(path, null, input, 403);
  const [receipt] = await Promise.all([call(confirm, null, answer), notify(event)]);
  await notify(event);
  assert.equal(receipt.paymentMethod, method);
  const order = await Order.findById(receipt.orderId).select('+testPayment');
  assert.equal(order.testPayment, env === 'test');
  if (env === 'live') assert.equal(order.paymentStatus, 'paid');
  assert.equal(await Order.countDocuments({ storeId: alpha.id, paymentMethod: method }), 1);
  await notify({ event: 'refund.processed', account_id: merchant, payload: { refund: { entity: refund } } });
  const ledger = { source: 'merchant', mode: env === 'live' ? 'live' : 'sandbox', storeId: alpha.id };
  assert.equal(await Ledger.countDocuments({ ...ledger, kind: 'capture' }), 1);
  assert.equal(await Ledger.countDocuments({ ...ledger, kind: 'refund' }), 1);
  await call(disconnect, a, null, 200, 'DELETE');
  await Store.updateOne({ _id: alpha.id }, { manualPlan: 'premium' });
  assert.equal((await call(root + '/website')).features.online, null);
});
