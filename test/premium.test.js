import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import mongoose from 'mongoose';
import dns from 'node:dns/promises';
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null',
  JWT_SECRET: randomUUID(),
  NODE_ENV: 'development',
  DEV_PLAN_SWITCHING: 'true',
  AI_DAILY_LIMIT: '2',
  RAZOR_TEST_API_KEY: 'rzp_test_fixture',
  RAZOR_KEY_SECRET: randomUUID(),
  RAZOR_WEBHOOK_SECRET: randomUUID(),
  RAZOR_PREMIUM_PLAN_ID: 'plan_premium_fixture',
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { getRazorpay } = await import('../routes/checkout.js');
const { User, Store, Product, Order, Subscription } = mongoose.models;
const root = '/api/public/silk',
  p = root + '/premium',
  s = '/api/seller/premium';
let server, url, owner, buyer, other, store, product, items, delivery;
async function api(path, user, body, method = body ? 'POST' : 'GET', code = 200, headers = {}) {
  const res = await fetch(url + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
      ...(user && { authorization: 'Bearer ' + signToken(user.id) }),
    },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (code) assert.equal(res.status, code, method + ' ' + path + ' ' + (data?.error || ''));
  return code ? data : res.status;
}
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/premium_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = await new Promise((resolve) => {
    const http = app.listen(0, '127.0.0.1', () => resolve(http));
  });
  url = 'http://127.0.0.1:' + server.address().port;
  [owner, buyer, other] = await User.create(
    ['seller', 'buyer', 'other'].map((name) => ({ email: name + '@example.test' })),
  );
  store = await Store.create({ slug: 'silk', name: 'Silk', ownerId: owner.id, developmentPlan: 'premium' });
  await Store.create({ slug: 'amber', name: 'Amber', ownerId: other.id, developmentPlan: 'basic' });
  product = await Product.create({
    storeId: store.id,
    name: 'Scarf',
    category: 'wraps',
    basePrice: 400,
    variants: [{ color: 'Red', colorHex: '#ff0000', sizes: [{ size: 'M', price: 150, stock: 50 /* shared by multiple purchases across this suite */ }] }],
  });
  items = [{ productId: product.id, quantity: 2, color: 'Red', size: 'M' }];
  delivery = {
    name: 'Buyer',
    email: 'order@example.test',
    address: 'Street',
    city: 'Madurai',
    pincode: '625001',
    state: 'Tamil Nadu',
    phone: '9876543210',
  };
});
after(async () => {
  server?.close();
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
test('store guard, purchase verification, moderation, photos and rating isolation', async () => {
  await api(s + '/reviews', other, null, 'GET', 403);
  await api(s + '/reviews', null, null, 'GET', 401);
  await api('/api/billing/development-plan', other, { plan: 'premium' });
  const order = await Order.create({
    storeId: store.id,
    userId: buyer.id,
    items,
    totalAmount: 300,
    status: 'processing',
    paymentMethod: 'cod',
  });
  const review = { orderId: order.id, productId: product.id, rating: 4, title: 'Good', comment: 'Comfortable' };
  await api(p + '/reviews', buyer, review, 'POST', 403);
  order.status = 'delivered';
  await order.save();
  await api(p + '/reviews', other, review, 'POST', 403);
  await api(p + '/reviews', buyer, { ...review, images: ['invalid'] }, 'POST', 400);
  const r = await api(p + '/reviews', buyer, review, 'POST', 201);
  await api(p + '/reviews', buyer, review, 'POST', 409);
  await api(s + '/reviews/' + r._id, other, { moderationStatus: 'published' }, 'PUT', 404);
  await api(s + '/reviews/' + r._id, owner, { rating: 5 }, 'PUT', 400);
  const list = () => api(p + '/reviews/' + product.id);
  assert.equal((await list()).total, 0);
  await api(s + '/reviews/' + r._id, owner, { moderationStatus: 'published', sellerReply: 'Thanks' }, 'PUT');
  const rows = await list();
  assert.equal(rows.average, 4);
  assert.equal(rows.rows[0].customerId, undefined);
  await api(p + '/reviews/' + r._id + '/report', buyer, {});
  assert.equal((await api(s + '/reviews', owner))[0].reported, true);
  await api(p + '/reviews/' + r._id, other, null, 'DELETE', 404);
});
test('campaign scheduling, isolated wishes, simulated domain and downgrade', async () => {
  const data = {
    name: 'Pongal',
    type: 'Countdown',
    heading: 'Season',
    description: '',
    image: '',
    mobile: '',
    background: '#222222',
    color: '#ffffff',
    button: 'Shop',
    destination: '/products',
    code: '',
    start: new Date(Date.now() + 60000).toISOString(),
    end: new Date(Date.now() + 90000).toISOString(),
    zone: 'Asia/Kolkata',
    priority: 1,
    visible: true,
    dismissible: false,
  };
  const c = await api(s + '/campaigns', owner, data);
  const list = async () => (await api(p + '/campaigns')).rows.length;
  assert.equal(await list(), 0);
  await api(s + '/campaigns/' + c._id, owner, { ...data, start: new Date(0).toISOString() }, 'PUT');
  assert.equal(await list(), 1);
  await api(
    s + '/campaigns/' + c._id,
    owner,
    { ...data, start: new Date(0).toISOString(), end: new Date(1).toISOString() },
    'PUT',
  );
  assert.equal(await list(), 0);
  await api(s + '/campaigns/' + c._id, other, null, 'DELETE', 404);
  await api(p + '/wishlist', buyer, { products: [product.id, product.id] });
  assert.deepEqual(await api(p + '/wishlist', buyer), [product.id]);
  assert.deepEqual(await api(p + '/wishlist', owner), []);
  await api('/api/public/amber/premium/wishlist', buyer, { products: [product.id] }, 'POST', 404);
  await api(s + '/domain', owner, { host: 'localhost' }, 'POST', 400);
  await api(s + '/domain', owner, { host: 'Silk.test' });
  const resolve = '/api/domains/resolve/silk.test';
  await api(resolve, null, null, 'GET', 404);
  await api(s + '/domain/check', owner, {});
  assert.equal((await api(resolve)).slug, 'silk');
  await api(s + '/branding', owner, { hideBranding: true, footer: 'Silk house', favicon: '' }, 'PUT');
  await api('/api/billing/development-plan', owner, { plan: 'free' });
  await api(resolve, null, null, 'GET', 404);
  await api(p + '/wishlist', buyer, null, 'GET', 403);
  assert.equal((await api(root + '/website')).identity, undefined);
  await api('/api/billing/development-plan', owner, { plan: 'premium' });
  assert.equal((await api(root + '/website')).identity.footer, 'Silk house');
  assert.equal((await api(p + '/wishlist', buyer)).length, 1);
  await api(s + '/domain', owner, null, 'DELETE');
  await api(resolve, null, null, 'GET', 404);
});
test('paise discounts, simultaneous last redemption, idempotency and account constraints', async () => {
  const c = {
    code: ' SAVE10 ',
    type: 'percent',
    value: 10,
    minimum: 50,
    maximum: 15,
    products: [],
    categories: ['wraps'],
    perCustomer: 0,
    first: false,
    limit: 1,
    active: true,
    start: new Date(0).toISOString(),
    end: new Date(Date.now() + 3600000).toISOString(),
  };
  await api(s + '/coupons', owner, c);
  await api(s + '/coupons', owner, c, 'POST', 409);
  const quote = await api(root + '/checkout/quote', null, { items, coupon: 'save10' });
  assert.equal(quote.totalAmount, 285);
  const requests = [1, 2].map(() => ({
    requestId: randomUUID(),
    items,
    delivery,
    coupon: 'save10',
    quoteId: quote.quoteId,
    totalAmount: 1,
  }));
  const statuses = await Promise.all(requests.map((body) => api(root + '/orders', null, body, 'POST', 0)));
  assert.deepEqual([...statuses].sort(), [201, 409]);
  const replay = await api(root + '/orders', null, requests[statuses.indexOf(201)]);
  assert.equal(replay.discount.amount, 15);
  await api(s + '/coupons', owner, { ...c, code: 'MEMBER', first: true });
  await api(root + '/checkout/quote', null, { items, coupon: 'MEMBER' }, 'POST', 401);
  await api(root + '/checkout/quote', buyer, { items, coupon: 'MEMBER' }, 'POST', 400);
});
test('payment retry, failure, cancellation, pending, cross-buyer and duplicate confirmation', async () => {
  await api(s + '/payments', owner, { online: true }, 'PUT');
  const { quoteId } = await api(root + '/checkout/quote', buyer, { items });
  for (const outcome of ['failed', 'cancelled', 'pending']) {
    const requestId = randomUUID();
    const deliveryPin = { consent: true, latitude: 13.09, longitude: 80.28, accuracy: 21 };
    const init = await api(p + '/payments', buyer, { requestId, items, delivery: { ...delivery, deliveryPin }, quoteId, amount: 1 });
    assert.equal(init.deliveryPin, undefined);
    assert.equal(init.mode, 'simulation');
    assert.equal(init.amount, 30000);
    const path = root + '/confirm-payment/' + init.intent;
    await api(path, other, { requestId, outcome }, 'POST', 404);
    assert.equal((await api(path, buyer, { requestId, outcome })).state, outcome);
    if (outcome === 'pending') {
      const confirm = () => api(path, buyer, { requestId, outcome: 'successful' });
      const r = await Promise.all([confirm(), confirm()]);
      assert.equal(r[0].orderId, r[1].orderId);
      assert.equal((await confirm()).orderId, r[0].orderId);
      assert.equal(r[0].deliveryPin, undefined);
      const detail = await api('/api/seller/orders/' + r[0].orderId, owner);
      assert.equal(detail.deliveryPin.latitude, deliveryPin.latitude);
    } else await api(path, buyer, { requestId, outcome: 'successful' }, 'POST', 409);
    assert.equal((await mongoose.models.StorePayment.findById(init.intent)).snapshot.deliveryPin, undefined);
  }
  assert.equal(await Order.countDocuments({ storeId: store.id, paymentMethod: 'simulation' }), 1);
});
test('accurate gross and paid totals, scoped customers, local drafts and recovery deduplication', async () => {
  await Order.create({ storeId: store.id, status: 'cancelled', totalAmount: 500 });
  const a = await api(s + '/analytics', owner);
  assert.equal(a.gross, 600);
  assert.equal(a.paid, 0);
  assert.equal(a.savings, 15);
  assert.equal(a.tests, 1);
  assert.equal((await api(s + '/customers', other)).length, 0);
  const input = {
    tool: 'Product',
    language: 'Tamil',
    tone: 'Warm',
    name: 'Silk',
    prompt: '',
    category: '',
    material: '',
    color: '',
    size: '',
    features: '',
    audience: '',
    version: 0,
  };
  assert.match((await api(s + '/ai', owner, input)).output, /அறிமுகம்/);
  await api(s + '/ai', owner, { ...input, tool: 'Insights' });
  await api(s + '/ai', owner, input, 'POST', 429);
  assert.equal((await api(s + '/ai', other)).used, 0);
  await api(p + '/recovery', buyer, { items, consent: true }, 'PUT');
  await api(s + '/recovery', owner, { delay: 0, incentive: '' }, 'PUT');
  const run = () => api(s + '/recovery/preview', owner, {});
  const results = await Promise.all([run(), run()]);
  assert.equal(results[0].created + results[1].created, 1);
  const { token } = (await api(s + '/recovery', owner)).rows[0];
  await api(p + '/restore', other, { token }, 'POST', 404);
  await api(p + '/restore', buyer, { token });
  await api(p + '/restore', buyer, { token }, 'POST', 404);
  await api(root + '/orders', buyer, { requestId: randomUUID(), items, delivery }, 'POST', 201);
  assert.equal((await api(s + '/recovery', owner)).rows[0].state, 'recovered');
  await api(root + '/recovery', buyer, null, 'DELETE');
  assert.deepEqual((await api(s + '/recovery', owner)).rows, []);
});
// Let a second HTTP request finish between the first order lookup and reservation.
// Both requests still use the actual MongoDB writes, without timing-dependent sleeps.
async function finishBeforeReservation(t, start, finish) {
  const Payment = mongoose.models.StorePayment;
  const reserve = Payment.findOneAndUpdate;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(Payment, 'findOneAndUpdate', async function (...args) {
    paused.resolve();
    await resume.promise;
    return reserve.apply(this, args);
  }, { times: 1 });

  // Run the competing request in the test. An assertion inside the mock would
  // become an unrelated HTTP 500 in the paused Express request.
  const late = start();
  let winner;
  try {
    await Promise.race([paused.promise, late.then(() => assert.fail('Payment never reached reservation'))]);
    winner = await finish();
  } finally {
    resume.resolve();
    // Drain both requests before teardown, preserving the first failure.
    await Promise.allSettled([late]);
  }
  return { winner, late: await late };
}

test('a late confirmation returns the winning receipt and commits the coupon once', async (t) => {
  await api(s + '/payments', owner, { online: true }, 'PUT');
  const coupon = 'RACE';
  await api(s + '/coupons', owner, {
    code: coupon, type: 'fixed', value: 10, minimum: 0, maximum: 0, products: [], categories: [],
    perCustomer: 0, first: false, limit: 1, active: true,
    start: new Date(0).toISOString(), end: new Date(Date.now() + 3600000).toISOString(),
  });
  const { quoteId } = await api(root + '/checkout/quote', buyer, { items, coupon });
  const requestId = randomUUID();
  const init = await api(p + '/payments', buyer, { requestId, items, delivery, quoteId, coupon });
  const path = root + '/confirm-payment/' + init.intent;
  const confirm = () => api(path, buyer, { requestId, outcome: 'successful' });
  const { winner, late } = await finishBeforeReservation(t, confirm, confirm);
  assert.deepEqual(late, winner);
  assert.equal(late.totalAmount, 290);
  assert.equal(late.discount.amount, 10);
  assert.deepEqual(await confirm(), winner);
  const key = { storeId: store.id, checkoutRequestId: requestId };
  assert.equal(await Order.countDocuments(key), 1);
  const intent = await mongoose.models.StorePayment.findOne({ storeId: store.id, request: requestId });
  assert.equal(intent.state, 'successful');
  assert.equal(intent.order.toString(), winner.orderId);
  assert.equal(intent.payment, init.reference);
  const discount = await mongoose.models.Coupon.findOne({ storeId: store.id, code: coupon });
  assert.equal(discount.claims.length, 1);
  assert.equal(discount.claims[0].key, requestId);
  assert.equal(discount.claims[0].until, null);
  await api(path, other, { requestId, outcome: 'successful' }, 'POST', 404);
  await api('/api/public/amber/confirm-payment/' + init.intent, buyer, { requestId, outcome: 'successful' }, 'POST', 404);
});

test('hosted domain approval is scoped, validates real DNS independently and respects renewal and cancellation', async t => {
  const { verifyPendingDomains } = await import('../premium/identity.js');
  const Domain = mongoose.models.StoreDomain;
  const config = { STOREFRONT_VERCEL_TOKEN: randomUUID(), STOREFRONT_VERCEL_PROJECT: 'prj_dns',
    PLATFORM_DOMAINS: 'platform.in', DODOMAIN_SECRET_KEY: '' };
  const originalEnv = { ...process.env };
  Object.assign(process.env, config);
  t.after(() => {
    for (const key of Object.keys(config)) {
      if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
    }
  });
  const path = s + '/domain', start = path + '/connect';
  async function seller(slug, manualPlan = 'premium') {
    const account = await User.create({ email: slug + '@example.test' });
    await Store.create({ slug, name: slug, ownerId: account.id, manualPlan });
    return account;
  }
  const alice = await seller('nectar'), bob = await seller('bloom'), carol = await seller('tulip');
  const host = 'shop.nectar.co.in', lookup = '/api/domains/resolve/' + host;
  const original = globalThis.fetch;
  let records, txt = '', attached = 0, ready = false, provider = 'ok';
  const connectUrl = 'https://app.dodomain.io/connect/dd_sess_fixture';
  t.mock.method(dns, 'resolveTxt', async name => {
    assert.equal(name, '_dodomain-challenge.' + host);
    return [[txt]];
  });
  t.mock.method(globalThis, 'fetch', async (dest, options) => {
    const u = new URL(dest);
    if (u.origin === url) return original(dest, options);
    if (u.href === 'https://app.dodomain.io/api/v1/sessions') {
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer ' + process.env.DODOMAIN_SECRET_KEY);
      records = JSON.parse(options.body);
      if (provider === 'limit') return Response.json({ private: 'secret' }, { status: 429 });
      return Response.json({ connectUrl: provider === 'ok' ? connectUrl : 'https://untrusted.example/connect/dd_sess_bad' });
    }
    assert.equal(u.origin, 'https://api.vercel.com');
    if (u.pathname.endsWith('/config')) {
      assert.equal(u.searchParams.get('projectIdOrName'), 'prj_dns');
      return Response.json({ misconfigured: !ready, recommendedCNAME: [{rank:1,value:'target.vercel-dns.com.'}],
        recommendedIPv4: [{rank:2,value:['192.0.2.2']},{rank:1,value:['192.0.2.1']}] });
    }
    if (options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), {name:host});
      attached++;
    }
    return Response.json({ name: host, verified: true });
  });
  assert.equal((await api(path, alice)).automaticSetup, false);
  await api(start, carol, {host}, 'POST', 503);
  process.env.DODOMAIN_SECRET_KEY = 'dd_sk_' + randomUUID();
  await api(start, null, {host}, 'POST', 401);
  await api(start, await seller('lily', 'basic'), {host}, 'POST', 403);
  await api(start, await seller('lilac', 'free'), {host}, 'POST', 403);
  await api(start, bob, {host:'co.in'}, 'POST', 400);
  await api(start, bob, {host:'platform.in'}, 'POST', 400);
  await api(start, alice, {host,records:[]}, 'POST', 400);
  assert.deepEqual(await api(start, alice, {host:'HTTPS://Shop.Nectar.co.in/'}), {connectUrl});
  const { automaticSetup, mapping } = await api(path, alice);
  assert.equal(automaticSetup, true);
  assert.equal(mapping.checking, true);
  assert.match(mapping.challenge, /^dodomain-verify=[a-f0-9]{48}$/);
  assert.deepEqual(records, { domain:'nectar.co.in', records:[
    {type:'CNAME', host:'shop', value:'target.vercel-dns.com'},
    {type:'TXT',host:'_dodomain-challenge.shop',value:mapping.challenge},
  ], returnUrl:'https://techvstore.vercel.app/dashboard/settings/domain?setup=return' });
  assert.doesNotMatch(JSON.stringify(await Domain.findOne({host}).lean()), /dd_sess_|dd_sk_/);
  await api(start, bob, {host}, 'POST', 409);
  await api(start, alice, {host:'shop.bloom.in'}, 'POST', 409);
  const run = async () => {
    await Domain.updateOne({host}, {nextCheckAt:new Date(0)});
    await Promise.all([verifyPendingDomains(),verifyPendingDomains()]);
  };
  await api(path+'/check', alice, {verified:true}, 'POST', 409);
  await run();
  assert.equal(attached,0);
  txt = mapping.challenge;
  await Store.updateOne({ownerId:alice.id}, {manualPlan:'free'});
  await run();
  assert.equal(attached,0);
  await Store.updateOne({ownerId:alice.id}, {manualPlan:'premium'});
  await api(start, alice, {host});
  await api(start, alice, {host}, 'POST', 429);
  await run();
  assert.equal(attached,1);
  await api(lookup, null, null, 'GET', 404);
  ready = true;
  await run();
  assert.equal(attached,1);
  assert.equal((await api(path,alice)).mapping.status,'Connected');
  assert.equal((await api(lookup)).slug,'nectar');
  assert.equal((await api('/api/store/me',alice)).publicUrl,'https://' + host);
  txt = '';
  await api(lookup, null, null, 'GET', 404);
  await api(path,alice,null,'DELETE');
  const apex = {host:'bloom.in'};
  await api(start,bob,apex);
  assert.deepEqual(records.records[0], {type:'A',host:'@',value:'192.0.2.1'});
  assert.equal(records.records[1].host,'_dodomain-challenge');
  await api(path,bob,null,'DELETE');
  assert.equal(await Domain.countDocuments(apex),0);
  for (provider of ['limit','unsafe']) {
    const err = await api(start,carol,apex,'POST',503);
    assert.doesNotMatch(err.error,/secret|untrusted|dd_sk_/);
    assert.equal(await Domain.countDocuments(apex),0);
  }
});

test('custom storefronts require DNS, hosting, premium access and a matching public origin', async t => {
  const saved = { ...process.env };
  const config = { STOREFRONT_VERCEL_TOKEN: randomUUID(), STOREFRONT_VERCEL_PROJECT: 'prj_test',
    STOREFRONT_VERCEL_TEAM: 'team_test', SSL_READY_DOMAINS: '', PLATFORM_DOMAINS: 'platform.in',
    PUBLIC_STOREFRONT_URL: 'https://customer-site.vercel.app' };
  Object.assign(process.env, config);
  t.after(() => {
    for (const key of Object.keys(config)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });
  const host = 'shop.brand.in';
  const path = s + '/domain';
  const lookup = '/api/domains/resolve/' + host;
  const client = await User.create({ email: 'domain@example.test' });
  const ds = await Store.create({ slug: 'canvas', name: 'Canvas', ownerId: client.id, manualPlan: 'basic' });
  const original = globalThis.fetch;
  let txt = '', ready = false, attached = 0, removed = 0;
  t.mock.method(dns, 'resolveTxt', async name => {
    assert.equal(name, '_inspire.' + host);
    return [[txt.slice(0, 10), txt.slice(10)]];
  });
  t.mock.method(globalThis, 'fetch', async (dest, options) => {
    const u = new URL(dest);
    if (u.origin === url) return original(dest, options);
    assert.equal(u.origin, 'https://api.vercel.com');
    assert.equal(u.searchParams.get('teamId'), 'team_test');
    if (options.method === 'POST') {
      assert.equal(u.pathname, '/v10/projects/prj_test/domains');
      assert.deepEqual(JSON.parse(options.body), { name: host });
      attached++;
    } else if (options.method === 'DELETE') {
      assert.equal(u.pathname, '/v9/projects/prj_test/domains/' + host);
      removed++;
      return new Response(null, {status:204});
    } else if (u.pathname.endsWith('/config')) {
      return Response.json({ misconfigured: !ready, recommendedCNAME: [{rank:1, value:'cname.test.'}] });
    }
    return Response.json({ name:host, verified:true });
  });
  await api(path, client, {host}, 'POST', 403);
  const plan = manualPlan => Store.updateOne({ _id: ds.id }, { manualPlan });
  const shared = config.PUBLIC_STOREFRONT_URL + '/s/canvas';
  const publicSite = '/api/public/canvas/website';
  assert.equal((await api('/api/store/me', client)).canConnectDomain, false);
  await plan('free');
  await api(path, client, {host}, 'POST', 403);
  await plan('premium');
  for (const invalid of ['brand.vercel.app','app.platform.in','https://app.platform.in/', 'https://brand.in/s/test',
    'https://user@brand.in', 'https://brand.in:8080', 'brand.in?x=1', '//brand.in', 'brand.in#login', 'https://127.0.0.1']) {
    await api(path, client, {host:invalid}, 'POST', 400);
  }
  const pending = await api(path, client, { host:' https://Shop.BRAND.in/ ' });
  assert.equal(pending.host, host);
  assert.equal((await api('/api/store/me', client)).publicUrl, shared);
  assert.equal((await api(publicSite)).customDomain, undefined);
  await api(path, owner, {host}, 'POST', 409);
  await api(lookup, null, null, 'GET', 404);
  await api(path + '/check', client, {}, 'POST', 409);
  assert.equal(attached, 0);
  txt = pending.challenge;
  const pendingDns = await api(path + '/check', client, {});
  assert.equal(pendingDns.dns.cname, 'cname.test.');
  assert.equal((await api(publicSite)).customDomain, undefined);
  await api(lookup, null, null, 'GET', 404);
  ready = true;
  assert.equal((await api(path + '/check', client, {})).status, 'Connected');
  assert.equal(attached, 1);
  const customer = config.PUBLIC_STOREFRONT_URL;
  const mapping = await api(lookup);
  assert.equal(mapping.slug, 'canvas');
  assert.equal(mapping.platform, customer);
  const settings = await api('/api/store/me', client);
  assert.equal(settings.publicUrl, 'https://' + host);
  assert.equal(settings.canConnectDomain, true);
  assert.equal((await api(publicSite)).customDomain, host);
  assert.equal((await api(root + '/website')).customDomain, undefined);
  const trusted = { origin: customer };
  await api('/api/public/canvas/website', null, null, 'GET', 200, trusted);
  await api('/auth/me', client, null, 'GET', 200, trusted);
  for (const page of ['/api/seller/premium/domain', '/api/store/me', '/api/super-admin/plans', '/api/billing/me']) {
    await api(page, client, null, 'GET', 403, trusted);
  }
  await api('/auth/me', client, null, 'GET', 403, { origin:'https://other.vercel.app' });
  assert.equal((await api('/api/store/me', client)).customDomain, host);
  const origin = 'https://' + host;
  const shop = '/api/public/canvas/website';
  const response = await fetch(url + shop, {headers:{origin}});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal((await fetch(url + shop, { method:'OPTIONS', headers:{origin,'access-control-request-method':'GET'} })).status, 204);
  for (const blocked of [root, s + '/domain', '/api/store/me']) {
    await api(blocked, null, null, 'GET', 403, {origin});
  }
  await api(shop, client, null, 'GET', 403, {origin});
  await api(shop, null, null, 'GET', 403, {origin:'https://other.brand.in'});
  await api(shop, null, null, 'GET', 403, {origin:'http://' + host});
  txt = '';
  await api(lookup, null, null, 'GET', 404);
  assert.equal((await api(publicSite)).customDomain, undefined);
  assert.equal((await api('/api/store/me', client)).publicUrl, shared);
  assert.equal((await api(path, client)).mapping.status, 'Check TXT record');
  txt = pending.challenge;
  await Store.updateOne({ _id: ds.id }, { isActive:false });
  await api(lookup, null, null, 'GET', 404);
  await Store.updateOne({ _id: ds.id }, { isActive:true, slug:'canvas-two' });
  assert.equal((await api(lookup)).slug, 'canvas-two');
  await plan('free');
  await api(lookup, null, null, 'GET', 404);
  assert.equal((await api('/api/store/me', client)).customDomain, undefined);
  assert.equal((await api('/api/public/canvas-two/website')).customDomain, undefined);
  await api(path + '/check', client, {}, 'POST', 403);
  await Store.updateOne({ _id: ds.id }, { $unset: { manualPlan: 1 } });
  // Exercise the provider-backed plan separately from development overrides.
  process.env.DEV_PLAN_SWITCHING = 'false';
  t.after(async () => {
    process.env.DEV_PLAN_SWITCHING = saved.DEV_PLAN_SWITCHING;
    await Subscription.deleteOne({userId:client.id,razorpaySubId:'sub_domain_test'});
  });
  const sub = await Subscription.create({userId: client.id, plan:'premium', requestedTier:'premium',
    status:'active', razorpaySubId:'sub_domain_test', verifiedPremium:true, currentPeriodEnd:new Date(Date.now()+60000)});
  assert.equal((await api('/api/public/canvas-two/website')).customDomain, host);
  await Subscription.updateOne({_id:sub.id},{currentPeriodEnd:new Date(Date.now()-1000)});
  await api(lookup, null, null, 'GET', 404);
  assert.equal((await api('/api/public/canvas-two/website')).customDomain, undefined);
  assert.equal((await api('/api/store/me', client)).publicUrl, customer + '/s/canvas-two');
  await api(path, client, null, 'GET', 403);
  await api('/api/store/domain', client, null, 'DELETE');
  assert.equal(removed, 1);
  await plan('premium');
  await api(lookup, null, null, 'GET', 404);
});

test('test subscription requires verified matched Premium plan, development fallback disabled', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ['NODE_ENV', 'DEV_PLAN_SWITCHING', 'BILLING_MODE', 'STORE_TEST_MERCHANTS']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.NODE_ENV = 'staging';
  process.env.DEV_PLAN_SWITCHING = 'false';
  process.env.BILLING_MODE = 'sandbox';
  await api(s + '/payments', owner, null, 'GET', 403);
  const rp = getRazorpay();
  let snapshot;
  rp.plans.fetch = async (id) => ({
    id,
    period: 'monthly',
    interval: 1,
    item: { currency: 'INR', amount: 69900 },
  });
  rp.subscriptions.create = async (opts) => (snapshot = { ...opts, id: 'sub_premium', status: 'created' });
  rp.subscriptions.fetch = async () => snapshot;
  await api('/api/billing/subscribe/premium', owner, {});
  const state = () => api('/api/billing/me', owner);
  assert.equal((await state()).plan, 'free');
  snapshot.status = 'active';
  snapshot.current_end = Math.floor(Date.now() / 1000) + 86400;
  const event = { event: 'subscription.activated', payload: { subscription: { entity: snapshot } } };
  const signature = createHmac('sha256', process.env.RAZOR_WEBHOOK_SECRET)
    .update(JSON.stringify(event))
    .digest('hex');
  await api('/api/billing/webhook', null, event, 'POST', 200, { 'x-razorpay-signature': signature });
  assert.equal((await state()).plan, 'premium');
  assert.equal((await api(s + '/payments', owner)).mode, undefined);
  assert.equal((await api(s + '/ai', owner)).preview, false);
  await api(s + '/recovery/preview', owner, {}, 'POST', 403);
  assert.equal(await Subscription.countDocuments(), 1);
  const m = { key: 'rzp_test_separate', secret: randomUUID(), webhook: randomUUID(), account: 'acc_silk' };
  process.env.STORE_TEST_MERCHANTS = JSON.stringify({ [store.id]: m });
  const { merchantClient } = await import('../premium/payments.js');
  const client = merchantClient(m.key, m.secret);
  const payment = { id: 'pay_test', status: 'captured', order_id: 'order_silk', currency: 'INR', amount: 30000 };
  client.orders.create = async () => ({ id: payment.order_id });
  client.payments.fetch = async () => payment;
  const { quoteId } = await api(root + '/checkout/quote', buyer, { items });
  const requestId = randomUUID();
  const opened = await api(p + '/payments', buyer, { requestId, quoteId, items, delivery });
  assert.equal(opened.key, m.key);
  assert.equal(opened.secret, undefined);
  const confirm = root + '/confirm-payment/' + opened.intent;
  const signature2 = createHmac('sha256', m.secret)
    .update(payment.order_id + '|' + payment.id)
    .digest('hex');
  const confirmation = { requestId, payment: payment.id, signature: signature2 };
  await api(confirm, buyer, { ...confirmation, signature: 'bad' }, 'POST', 400);
  payment.amount = 1;
  await api(confirm, buyer, confirmation, 'POST', 409);
  payment.amount = 30000;
  const hook = '/api/merchant/' + store.id + '/webhook';
  const body = { event: 'payment.captured', account_id: m.account, payload: { payment: { entity: payment } } };
  const headers = {
    'x-razorpay-signature': createHmac('sha256', m.webhook).update(JSON.stringify(body)).digest('hex'),
  };
  await api(hook, null, body, 'POST', 400);
  const stock = async () => (await Product.findById(product.id)).variants[0].sizes[0].stock;
  const initialStock = await stock();
  const key = { storeId: store.id, checkoutRequestId: requestId };
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!topology.setName && topology.msg !== 'isdbgrid') {
    // Staging must refuse non-transactional order writes. Only the local test
    // can retry on standalone MongoDB using the serialized inventory path.
    const blocked = await api(hook, null, body, 'POST', 503, headers);
    assert.equal(blocked.error, 'Order storage is not ready');
    assert.equal(await Order.countDocuments(key), 0);
    assert.equal(await stock(), initialStock);
    process.env.NODE_ENV = 'test';
  }
  const notify = () => api(hook, null, body, 'POST', 200, headers);
  const submit = () => api(confirm, buyer, confirmation);
  const { winner, late: receipt } = await finishBeforeReservation(t, submit, notify);
  assert.equal(winner.received, true);
  assert.equal(receipt.paymentMethod, 'razorpay_test');
  const [retry] = await Promise.all([submit(), notify(), notify()]);
  assert.deepEqual(retry, receipt);
  const captures = await mongoose.models.PlatformLedger.find({
    storeId: store.id, source: 'merchant', kind: 'capture', payment: payment.id,
  });
  assert.deepEqual(captures.map(entry => entry.amount), [payment.amount]);
  // A different payment must never replace the winner, even for the same provider order.
  const second = { ...payment, id: 'pay_other' };
  client.payments.fetch = async (id) => id === second.id ? second : payment;
  await api(confirm, buyer, {
    requestId, payment: second.id,
    signature: createHmac('sha256', m.secret).update(second.order_id + '|' + second.id).digest('hex'),
  }, 'POST', 409);
  assert.equal((await api(confirm, buyer, confirmation)).orderId, receipt.orderId);
  const intent = await mongoose.models.StorePayment.findById(opened.intent);
  assert.equal(intent.state, 'successful');
  assert.equal(intent.payment, payment.id);
  assert.equal(intent.order.toString(), receipt.orderId);
  assert.equal(await Order.countDocuments(key), 1);
  assert.equal(await stock(), initialStock - items[0].quantity);
  assert.equal(await Order.countDocuments({ paymentMethod: 'razorpay_test' }), 1);
});
