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
let merchant = 'acc_Alpha', charge, mode = 'test', refresh = 0, revokeFailure = false, onCreate;
let testAccessStatus = 200;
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
    if (endpoint.startsWith('https://api.razorpay.com/v1/orders?count=1&from=')) {
      assert.equal(options.method, 'GET');
      return Response.json({ entity: 'collection', items: [] }, { status: testAccessStatus });
    }
    if (endpoint === 'https://api.razorpay.com/v1/orders') {
      if (onCreate) await onCreate();
      return Response.json({ ...body, id: 'order_' + (merchant === 'acc_Sandbox' ? 'sandbox' : mode) });
    }
    if (endpoint === 'https://api.razorpay.com/v1/payments/' + charge?.id) return Response.json(charge);
    if (endpoint === 'https://api.razorpay.com/v1/payments/pay_failed')
      return Response.json({ ...charge, id: 'pay_failed', status: 'failed' });
    if (endpoint === 'https://api.razorpay.com/v1/refunds/'+refund.id) {
      if(refund.unavailable)throw Error('Offline fixture');
      return Response.json(refund);
    }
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
async function start(user, options = {}) {
  const result = await call(seller + '/razorpay/start', user, options);
  const auth = new URL(result.url);
  assert.equal(auth.origin + auth.pathname, 'https://auth.razorpay.com/authorize');
  assert.equal(auth.searchParams.get('scope'), 'read_write');
  assert.equal(auth.searchParams.get('redirect_uri'), partnerConfig().redirect);
  return auth.searchParams.get('state');
}
async function authorize(user, options) {
  const state = await start(user, options);
  const location = await callback(state);
  assert.match(location, /^https:\/\/shop\.example\.test\/dashboard\/payments#razorpay=[a-f0-9]{64}$/);
  return { state, ticket: location.split('=')[1] };
}
const finish = (user, body, expected) => call(seller + '/razorpay/finish', user, body, expected);
const notify = (event, expected = 200, key = webhook) =>
  call(hook, null, event, expected, 'POST', { 'x-razorpay-signature': sign(key, JSON.stringify(event)) });
const lifecycle = (state, created_at = Math.floor(Date.now()/1000)) => ({
  event: 'account.' + state, account_id: merchant, created_at,
  payload: { account: { entity: { id: merchant.slice(4), entity: 'merchant', activated: true, live: true,
    detail: { activation_status: state, contact_email: 'sensitive@example.test' } } } },
});
const consent = { autoEnable: true, mode: 'test' };
async function settings(user) {
  const value = await call(seller, user);
  assert.ok(!JSON.stringify(value).includes('sensitive'));
  return value;
}
const toggle = (user, value, online, expected = 200) => call(seller, user, {
  online, merchant: value.partner.merchant, mode: value.mode, connection: value.partner.connection,
}, expected, 'PUT');
const refund = { id: 'rfnd_123', payment_id: 'pay_123', amount: 500, currency: 'INR', status: 'processed',
  created_at: Math.floor(Date.now() / 1000) };

test('configuration prevents live keys in staging, test in production, or reused secrets', () => {
  assert.throws(() => partnerConfig({ ...process.env, RAZORPAY_PARTNER_MODE: 'live' }));
  assert.throws(() => partnerConfig({ ...process.env, NODE_ENV: 'production' }));
  assert.throws(() => partnerConfig({ ...process.env, RAZORPAY_PARTNER_WEBHOOK_SECRET: secret }));
  assert.equal(partnerConfig({}), null);
  assert.equal(partnerConfig({ ...process.env, NODE_ENV: 'production', RAZORPAY_PARTNER_MODE: 'live',
    RAZORPAY_PARTNER_LIVE_APPROVED: '' }).checkout, false);
});
test('Premium and one-time OAuth grants are enforced, including stolen tickets, denial and expiry', async () => {
  await call(seller + '/razorpay/start', null, {}, 401);
  await call(seller + '/razorpay/start', b, {}, 403);
  await call(seller + '/razorpay/start', a, { storeId: beta.id }, 400);
  await call(seller + '/razorpay/start', a, { ...consent, mode: 'live' }, 409);
  await call(seller + '/razorpay/start', a, { ...consent, status: 'activated' }, 400);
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
test('seller verification uses only current signed account details and never exposes bank or KYC data', async () => {
  const previous = merchant;
  merchant = 'acc_Verification';
  const owner = await User.create({ email: 'verification@example.test' });
  await Store.create({ ownerId: owner.id, slug: 'verification', name: 'Verification', manualPlan: 'premium' });
  const none = { kyc: null, bank: null, updatedAt: null };
  try {
    await finish(owner, await authorize(owner));
    const read = async () => (await settings(owner)).partner.verification;
    assert.deepEqual(await read(), none);
    const now = Math.floor(Date.now()/1000);
    const event = (state, bank, offset) => {
      const body = lifecycle(state, now + offset);
      const account = body.payload.account.entity;
      delete account.detail;
      account.merchant_detail = {
        activation_status: state, bank_details_verification_status: bank,
        bank_account_number: 'sensitive-bank', promoter_pan: 'sensitive-pan',
        kyc_clarification_reasons: ['sensitive-note'],
      };
      return body;
    };
    await call(seller, owner, { online: true, verification: { kyc: 'approved', bank: 'verified' } }, 400, 'PUT');
    const granted = event('activated', 'verified', 5);
    await notify(granted, 400, secret);
    const conflicting = event('activated', 'verified', 1);
    conflicting.payload.account.entity.merchant_detail.activation_status = 'under_review';
    await notify(conflicting, 400);
    assert.deepEqual(await read(), none);
    await notify(event('activated_kyc_pending', 'not_initiated', 0));
    assert.equal((await settings(owner)).partner.ready, false);
    assert.equal((await read()).kyc, 'pending');
    await notify(event('under_review', 'initiated', 1));
    assert.deepEqual(await read(), {
      kyc: 'under_review', bank: 'initiated', updatedAt: new Date((now + 1)*1000).toISOString(),
    });
    await notify(event('needs_clarification', 'failed', 2));
    assert.equal((await read()).bank, 'failed');
    await notify(event('activated', 'initiated', 3));
    assert.equal((await read()).kyc, 'approved');
    assert.equal((await read()).bank, 'initiated');
    await notify({ event: 'product.payment_gateway.under_review', account_id: merchant, created_at: now + 4,
      payload: { merchant_product: { entity: { merchant_id: merchant, bank_details_verification_status: 'verified' } } } });
    assert.equal((await settings(owner)).partner.status, 'under_review');
    assert.equal((await read()).kyc, 'approved');
    assert.equal((await read()).bank, 'initiated');
    await notify(granted);
    await notify(event('needs_clarification', 'failed', 2));
    assert.equal((await read()).bank, 'verified');
    assert.equal((await settings(owner)).enabled, false);
    assert.deepEqual((await settings(a)).partner.verification, none);
    await notify(event('activated', 'sensitive-unknown', 6));
    assert.equal((await read()).bank, null);
    const minimal = lifecycle('activated', now + 7);
    delete minimal.payload.account.entity.detail;
    await notify(minimal);
    assert.equal((await read()).kyc, null);
    await notify(event('activated', 'verified', 8));
    const saved = await mongoose.models.RazorpayApproval.findById(JSON.stringify(['test', 'testClient', merchant]));
    assert.equal(saved.account.bank, 'verified');
    assert.ok(!JSON.stringify(saved).includes('sensitive'));
    await Link.updateOne({ owner: owner.id }, { reconnect: true });
    assert.deepEqual(await read(), none);
    await finish(owner, await authorize(owner));
    assert.deepEqual(await read(), none);
    await call(disconnect, owner, null, 200, 'DELETE');
    assert.ok(!(await settings(owner)).partner.verification);
  } finally {
    merchant = previous;
  }
});
test('signed lifecycle controls automatic test checkout and repeated approvals cannot override a pause', async () => {
  merchant = 'acc_Beta';
  const grant = await authorize(b, consent);
  assert.equal((await settings(b)).partner.status, 'in_progress');
  const time = Math.floor(Date.now()/1000);
  const event = (name, offset) => lifecycle(name, time + offset);
  await notify(event('under_review', 0));
  await finish(b, grant);
  const pending = await settings(b);
  assert.equal(pending.partner.status, 'under_review');
  assert.equal(pending.enabled, false);
  await toggle(b, pending, true, 409);
  const approved = event('activated', 2);
  await notify(approved, 400, secret);
  await notify({ ...approved, account_id: 'acc_Alpha' }, 403);
  await notify({ ...approved, mode: 'live' }, 403);
  await notify({ ...approved, client_id: 'other' }, 403);
  await notify({ ...approved, payload: {} }, 400);
  await notify(event('needs_clarification', 1));
  assert.equal((await settings(b)).partner.status, 'needs_clarification');
  await call('/api/public/beta/premium/payments', null, {}, 403);
  await Promise.all([notify(approved), notify(approved), notify(event('under_review', 0))]);
  assert.equal((await settings(b)).enabled, true);
  assert.equal((await settings(a)).enabled, false);
  assert.equal((await call('/api/public/beta/website')).features.online, 'razorpay_test');
  const evidence = await mongoose.models.RazorpayApproval.findOne({ 'account.at': time + 2 });
  assert.equal(evidence.revision, 3);
  assert.ok(!JSON.stringify(evidence).includes('sensitive'));
  await toggle(b, pending, false);
  await notify(approved);
  await notify(event('activated', 3));
  assert.equal((await settings(b)).enabled, false);
  await toggle(b, pending, true);
  await notify(event('suspended', 3));
  await notify(event('activated', 3));
  assert.equal((await settings(b)).partner.status, 'suspended');
  await notify(event('activated', 4));
  assert.equal((await settings(b)).enabled, false);
  await toggle(b, pending, true);
  await Store.updateOne({ _id: beta.id }, { manualPlan: 'basic' });
  await Store.updateOne({ _id: beta.id }, { manualPlan: 'premium' });
  assert.equal((await settings(b)).enabled, false);
  await toggle(b, pending, true);
  await Link.updateOne({ storeId: beta.id }, { refreshUntil: new Date(0) });
  const count = calls.length;
  await notify(event('rejected', 5));
  assert.equal(calls.length, count);
  assert.equal((await settings(b)).partner.status, 'rejected');
  assert.equal((await settings(b)).partner.reconnect, true);
  const reconnect = await authorize(b, consent);
  await notify(event('activated', 6));
  await finish(b, reconnect);
  assert.equal((await settings(b)).enabled, true);
  await toggle(b, pending, true, 409);
  await call(disconnect, b, null, 200, 'DELETE');
  await notify(event('activated', 6), 403);
  await finish(b, await authorize(b, consent));
  await notify(event('activated', 6));
  assert.equal((await settings(b)).partner.status, 'awaiting_confirmation');
  assert.equal((await settings(b)).enabled, false);
  await notify(event('activated', 7));
  assert.equal((await settings(b)).enabled, true);
  process.env.RAZORPAY_PARTNER_REQUIRE_GATEWAY = 'true';
  assert.equal((await settings(b)).enabled, false);
  const gateway = (state, offset) => ({
    event: 'product.payment_gateway.' + state, account_id: merchant, created_at: time + offset,
    payload: { merchant_product: { entity: { merchant_id: merchant, activation_status: state } } },
  });
  await notify({ ...gateway('activated', 8), event: 'product.payment_links.activated' });
  assert.equal((await settings(b)).enabled, false);
  await notify(gateway('under_review', 8));
  assert.equal((await settings(b)).partner.status, 'under_review');
  await notify(gateway('activated', 9));
  assert.equal((await settings(b)).enabled, true);
  // Delivery was reversed. Keep the newer status but require fresh consent.
  await notify(event('activated', 11));
  await notify(event('suspended', 10));
  const reinstated = await settings(b);
  assert.equal(reinstated.partner.status, 'activated');
  assert.equal(reinstated.enabled, false);
  await toggle(b, reinstated, true);
  await notify(event('suspended', 10));
  assert.equal((await settings(b)).enabled, true);
  await notify(gateway('needs_clarification', 10));
  assert.equal((await settings(b)).enabled, false);
  delete process.env.RAZORPAY_PARTNER_REQUIRE_GATEWAY;
  assert.equal((await settings(b)).enabled, false);
  await call(disconnect, b, null, 200, 'DELETE');
  merchant = 'acc_Alpha';
});
for (const env of ['test', 'live']) test(env + ' checkout verifies merchant capture, webhook races, refunds and disconnect', async () => {
  if (env === 'live') {
    process.env.NODE_ENV = 'production';
    process.env.RAZORPAY_PARTNER_MODE = mode = 'live';
    process.env.RAZORPAY_PARTNER_LIVE_APPROVED = 'true'; // In-process fake provider only.
    await finish(a, await authorize(a));
  }
  const method = env === 'live' ? 'razorpay' : 'razorpay_test';
  assert.equal((await call(seller, a)).partner.lastOrder, null);
  const root = '/api/public/alpha';
  const items = [{ productId: product.id, color: 'Red', size: 'M', quantity: 1 }];
  // Exercise a private guest design through the fake partner's capture and replay.
  // The other pass still checks a standard purchase with the same variant.
  const headers = {};
  if (env === 'test') {
    headers['X-Design-Key'] = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const updated = await call('/api/seller/products/' + product.id, a, { personalization: {
      mode: 'optional', title: 'Print', fields: [{ id: 'letters', label: 'Initials', type: 'text', required: true }],
    } }, 200, 'PUT');
    const url = root + '/products/' + product.id + '/designs';
    const draft = await call(url, null, { version: updated.personalization.version }, 201, 'POST', headers);
    const saved = await call(url + '/' + draft.id + '/save', null, {
      revision: 0, answers: { letters: 'AZ' }, variantPrice: 150, color: 'Red', size: 'M', confirmed: true,
    }, 200, 'POST', headers);
    Object.assign(items[0], { designId: saved.id, designRevision: saved.revision });
  }
  const { quoteId } = await call(root + '/checkout/quote', null, { items }, 200, 'POST', headers);
  const requestId = randomUUID();
  const input = { requestId, delivery, items, quoteId, amount: 1, mode: method };
  const path = root + '/premium/payments';
  await call(path, null, input, 403);
  const initial = await settings(a);
  assert.equal(initial.partner.status, 'awaiting_confirmation');
  if (env === 'live') {
    process.env.RAZORPAY_PARTNER_TEST_STORE_ID = alpha.id;
    assert.equal((await settings(a)).partner.testAvailable, false);
    await call(seller, a, { online: true, testOnly: true, mode: method, merchant,
      connection: initial.partner.connection }, 409, 'PUT');
    delete process.env.RAZORPAY_PARTNER_TEST_STORE_ID;
  }
  await toggle(a, initial, true, 409);
  await notify(lifecycle('activated'));
  assert.equal((await settings(a)).enabled, false);
  await toggle(a, initial, true);
  assert.equal((await call(root + '/website')).features.online, method);
  await call(path, null, { ...input, mode: 'simulation' }, 409);
  const intent = await call(path, null, input, 200, "POST", headers);
  assert.equal((await call(seller, a)).partner.lastOrder, null);
  assert.equal(intent.amount, 15000);
  assert.equal(intent.key, tokens().public_token);
  assert.equal(intent.reference, 'order_' + env);
  assert.equal((await call(path, null, input)).intent, intent.intent);
  assert.equal(calls.filter(x => x.endpoint.endsWith('/orders')).length, env === 'test' ? 1 : 2);
  await call(disconnect, a, null, 409, 'DELETE');
  charge = { id: 'pay_123', order_id: intent.reference, amount: 15000, status: 'captured', currency: 'INR' };
  await notify({ event: 'payment.failed', account_id: merchant,
    payload: { payment: { entity: { id: 'pay_failed', order_id: intent.reference } } } });
  assert.equal((await settings(a)).rows.find(row => row.reference === intent.reference).failedAttempt, 'pay_failed');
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
  if (env === 'test') {
    const job = await call('/api/seller/orders/' + order.id + '/items/' + order.items[0].id + '/design', a);
    assert.equal(job.answers.letters, 'AZ');
    assert.equal(job.history.length, 1);
  }
  await Store.updateOne({ _id: alpha.id }, { manualPlan: 'premium' });
  assert.equal((await call(seller, a)).partner.lastOrder, order.id);
  assert.equal((await call(seller, b)).partner.lastOrder, null);
  await Store.updateOne({ _id: alpha.id }, { manualPlan: 'free' });
  assert.equal(order.testPayment, env === 'test');
  if (env === 'live') assert.equal(order.paymentStatus, 'paid');
  assert.equal(await Order.countDocuments({ storeId: alpha.id, paymentMethod: method }), 1);
  assert.equal((await Product.findById(product.id)).variants[0].sizes[0].stock, env === 'test' ? 4 : 3);
  await call('/api/seller/orders/'+order.id+'/status',a,{status:'delivered'},200,'PUT');
  const returns='/api/seller/returns/orders/'+order.id;
  const created=await call(returns,a,{verified:true,lineId:order.items[0].id,requestId:randomUUID(),quantity:1,
    remedy:'refund',reason:'missing',message:'Seller verified buyer and missing item'});
  const casePath=returns+'/'+created.cases[0].id;
  await call(casePath+'/approve',a,{version:1,requestId:randomUUID(),quantity:1,returnless:true,message:'Item missing.'});
  await call(casePath+'/refund',a,{version:2,requestId:randomUUID(),method:'Cash',last4:'3456',repaid:true,collected:true},409);
  const pending=await call(casePath+'/track',a,{version:2,requestId:randomUUID(),reference:'rfnd_123'});
  assert.equal(pending.cases[0].paid,0);
  const eventForRefund=()=>({event:'refund.'+refund.status,account_id:merchant,payload:{refund:{entity:refund}}});
  await notify({...eventForRefund(),account_id:'acc_Missing'},403);
  refund.unavailable=true;
  await notify(eventForRefund(),503);
  delete refund.unavailable;
  assert.equal((await call(returns,a)).cases[0].status,'waiting');
  refund.status='failed';
  await notify(eventForRefund());
  assert.equal((await call(returns,a)).cases[0].status,'failed');
  refund.status='processed';
  await Promise.all([notify(eventForRefund()),notify(eventForRefund())]);
  const partial=(await call(returns,a)).cases[0];
  assert.equal(partial.status,'partial');
  assert.equal(partial.paid,500);
  const ledger = { source: 'merchant', mode: env === 'live' ? 'live' : 'sandbox', storeId: alpha.id };
  assert.equal(await Ledger.countDocuments({ ...ledger, kind: 'capture' }), 1);
  assert.equal(await Ledger.countDocuments({ ...ledger, kind: 'refund' }), 1);
  Object.assign(refund,{id:'rfnd_more',amount:14500,notes:env==='test'?{returnCaseId:partial.id}:{}});
  await notify(eventForRefund());
  if(env==='live'){
    assert.equal((await call(returns,a)).cases[0].status,'partial');
    await call(casePath+'/track',a,{version:partial.version,requestId:randomUUID(),reference:refund.id});
  }
  const settled=(await call(returns,a)).cases[0];
  assert.equal(settled.status,'refunded');
  assert.equal(settled.paid,15000);
  Object.assign(refund,{id:'rfnd_123',amount:500,notes:{}});
  await notify(eventForRefund());
  assert.equal((await call(returns,a)).cases[0].paid,15000);
  await call(disconnect, a, null, 200, 'DELETE');
  await Store.updateOne({ _id: alpha.id }, { manualPlan: 'premium' });
  assert.equal((await call(seller, a)).partner.lastOrder, null);
  assert.equal((await call(root + '/website')).features.online, null);
});

test('approval lost during provider order creation withholds checkout and keeps the order unpaid', async () => {
  process.env.NODE_ENV = 'development';
  process.env.RAZORPAY_PARTNER_MODE = mode = 'test';
  delete process.env.RAZORPAY_PARTNER_LIVE_APPROVED;
  merchant = 'acc_Another';
  await finish(a, await authorize(a, consent));
  const now = Math.floor(Date.now()/1000);
  await notify(lifecycle('activated', now));
  const items = [{ productId: product.id, color: 'Red', size: 'M', quantity: 1 }];
  const { quoteId } = await call('/api/public/alpha/checkout/quote', null, { items });
  const requestId = randomUUID();
  onCreate = () => notify(lifecycle('suspended', now + 1));
  await call('/api/public/alpha/premium/payments', null, {
    items, quoteId, requestId, delivery, mode: 'razorpay_test',
  }, 403);
  onCreate = null;
  assert.equal((await mongoose.models.StorePayment.findOne({ request: requestId })).state, 'failed');
  assert.equal((await call('/api/public/alpha/website')).features.online, null);
  assert.equal((await Product.findById(product.id)).variants[0].sizes[0].stock, 3);
  await call(disconnect, a, null, 200, 'DELETE');
});

test('one allowlisted test store can check OAuth, opt in and capture ₹1 without granting activation', async () => {
  merchant = 'acc_Sandbox';
  await finish(a, await authorize(a, consent));
  const initial = await settings(a);
  const input = { online: true, merchant, mode: 'razorpay_test', connection: initial.partner.connection, testOnly: true };
  const optIn = expected => call(seller, a, input, expected, 'PUT');
  const website = async () => (await call('/api/public/alpha/website')).features.online;
  try {
    assert.equal(initial.partner.testAvailable, false);
    process.env.RAZORPAY_PARTNER_TEST_STORE_ID = beta.id;
    await optIn(409);
    // Match a pre-consent grant. The original enabled flag cannot authorize this flow.
    await Link.updateOne({ storeId: alpha.id }, {
      $unset: { connection: 1, startedAt: 1, consentAt: 1, access: 1, autoEnable: 1, testOnly: 1 },
      $set: { enabled: true },
    });
    process.env.RAZORPAY_PARTNER_TEST_STORE_ID = alpha.id;
    await optIn(409);
    const legacy = await settings(a);
    assert.match(legacy.partner.connection, /^[a-f0-9]{64}$/);
    assert.equal((await Link.findOne({ storeId: alpha.id })).connection, undefined);
    initial.partner.connection = input.connection = legacy.partner.connection;
    await call(seller, null, input, 401, 'PUT');
    await call(seller, b, input, 503, 'PUT');
    await call(seller, a, { ...input, connection: 'stale' }, 409, 'PUT');
    await toggle(a, initial, true, 409);
    process.env.RAZORPAY_PARTNER_REQUIRE_GATEWAY = 'true';
    await optIn(409);
    delete process.env.RAZORPAY_PARTNER_REQUIRE_GATEWAY;
    assert.equal((await settings(a)).partner.testAvailable, true);
    assert.equal(await website(), null);
    testAccessStatus = 503;
    await optIn(502);
    assert.equal(await website(), null);
    testAccessStatus = 200;
    await optIn(200);
    const result = await settings(a);
    assert.equal((await Link.findOne({ storeId: alpha.id })).connection, input.connection);
    assert.equal(result.partner.status, 'awaiting_confirmation');
    assert.equal(result.partner.ready, false);
    assert.deepEqual(result.partner.verification, { kyc: null, bank: null, updatedAt: null });
    assert.equal(await website(), 'razorpay_test');
    delete process.env.RAZORPAY_PARTNER_TEST_STORE_ID;
    assert.equal(await website(), null);
    process.env.RAZORPAY_PARTNER_TEST_STORE_ID = alpha.id;
    await toggle(a, result, false);
    assert.equal(await website(), null);
    await optIn(200);
    const sample = await Product.create({storeId: alpha.id, name: 'Test only', category: 'Sample', basePrice: 1});
    const items = [{ productId: sample.id, quantity: 1 }];
    const { quoteId } = await call('/api/public/alpha/checkout/quote', null, { items });
    const requestId = randomUUID();
    const intent = await call('/api/public/alpha/premium/payments', null, {items, requestId, delivery, quoteId, mode: input.mode});
    assert.equal(intent.amount, 100);
    assert.equal(intent.mode, 'razorpay_test');
    charge = { id: 'pay_sandbox', order_id: intent.reference, amount: 100, status: 'captured', currency: 'INR' };
    const receipt = await call('/api/public/alpha/confirm-payment/' + intent.intent, null,
      { requestId, payment: charge.id, signature: sign(secret, intent.reference + '|' + charge.id) });
    const saved = await Order.findById(receipt.orderId).select('+testPayment');
    assert.equal(saved.totalAmount, 1);
    assert.equal(saved.testPayment, true);
    assert.equal((await settings(a)).partner.lastOrder, saved.id);
    const now = Math.floor(Date.now()/1000);
    await notify(lifecycle('under_review', now));
    assert.equal(await website(), null);
    await optIn(409);
    await notify(lifecycle('suspended', now + 1));
    await optIn(409);
    assert.equal(await website(), null);
  } finally {
    delete process.env.RAZORPAY_PARTNER_TEST_STORE_ID;
    delete process.env.RAZORPAY_PARTNER_REQUIRE_GATEWAY;
    testAccessStatus = 200;
  }
});
