import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const port = Number(process.env.RELEASE_TEST_PORT);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const database = 'platform_test_' + randomBytes(8).toString('hex');
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null',
  JWT_SECRET: randomUUID(),
  PLATFORM_MFA_KEY: randomUUID(),
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:' + port + '/' + database,
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { totp } = await import('../platform/access.js');
const { post } = await import('../platform/ledger.js');
const { recurring, csv } = await import('../platform/reports.js');
const { persistOrder } = await import('../services/inventory.js');
const { User, Store, Product, Order, Subscription, PlatformAudit } = mongoose.models;
let listener, url, owner, auth, staff, store, seller, other;
const base = '/api/super-admin';
async function api(path, session, body, expected = 200, method = body ? 'POST' : 'GET') {
  const res = await fetch(url + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(session?.token && { authorization: 'Bearer ' + session.token }),
      ...(session?.proof && { 'x-platform-proof': session.proof }),
    },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, expected, path);
  return res.headers.get('content-type').includes('json') ? res.json() : res.text();
}
const session = (u) => ({ token: signToken(u.id, u.sessionVersion) });
async function enroll(u) {
  const a = session(u);
  const { secret, enrollment } = await api(base + '/enroll', a, {});
  const bits = [...secret]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const code = totp(key, Math.floor(Date.now() / 30000));
  const { proof, codes } = await api(base + '/verify', a, { code, enrollment });
  await api(base + '/verify', a, { code }, 403);
  return { ...a, proof, codes };
}
function action(target, action, value, extra = {}) {
  return { target, confirm: target, action, value, reason: 'Testing an authorized change', ...extra };
}
before(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  listener = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  url = 'http://127.0.0.1:' + listener.address().port;
  [owner, staff, seller, other] = await User.create(
    ['owner', 'staff', 'seller', 'other'].map((name) => ({ email: name + '@example.test' })),
  );
  store = await Store.create({ ownerId: seller._id, name: 'Indigo', slug: 'indigo' });
});
after(async () => {
  listener?.close();
  if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
test('one-time owner bootstrap, role boundary, MFA challenge, replay and recovery', async () => {
  assert.equal(totp(Buffer.from('12345678901234567890'), 1), '287082');
  await api(base + '/access', null, undefined, 401);
  const guest = await api(
    '/auth/register',
    null,
    { email: 'visitor@example.test', password: randomUUID(), platformRole: 'owner', role: 'admin' },
    201,
  );
  await api(base + '/access', guest, undefined, 403);
  const legacy = await User.create({ email: 'admin@example.test', role: 'admin' });
  await api(base + '/access', session(legacy), undefined, 403);
  const args = ['scripts/platform-owner.mjs', '--user', owner.id, '--environment', 'test', '--database', database];
  await promisify(execFile)(process.execPath, args);
  assert.equal((await User.findById(owner.id)).platformRole, undefined);
  args.push('--confirm', owner.id);
  for (let i = 0; i < 2; i++) await promisify(execFile)(process.execPath, args);
  owner = await User.findById(owner.id);
  await api(base + '/records/users', session(owner), undefined, 403);
  auth = await enroll(owner);
  await api(base + '/records/users', { ...session(owner), proof: auth.proof }, undefined, 403);
  await api(base + '/verify', auth, { code: auth.codes[0] });
  await api(base + '/verify', auth, { code: auth.codes[0] }, 403);
  await Promise.all(
    ['suspend', 'role'].map((k) => api(base + '/actions', auth, action(owner.id, k, 'none'), 409)),
  );
  assert.equal(await User.countDocuments({ platformRole: 'owner' }), 1);
  assert.ok(await PlatformAudit.exists({ outcome: 'denied' }));
});
test('local owner access requires the isolated preview settings', async (t) => {
  const settings = {
    NODE_ENV: 'development',
    LOCAL_OWNER_PASSWORD_ONLY: 'true',
    BIND_HOST: '127.0.0.1',
    CLIENT_BASE_URL: 'http://127.0.0.1:8091',
  };
  const previous = Object.keys(settings).map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);
  owner.password = randomUUID();
  const credentials = { email: owner.email, password: owner.password };
  await owner.save();
  await api('/auth/login', null, { ...credentials, password: randomUUID() }, 401);
  const login = await api('/auth/login', null, credentials);
  const { access } = await api(base + '/access', login);
  assert.equal(access?.passwordOnly, true);
  assert.equal(access.role, 'owner');
  const verified = { token: login.token, proof: access.proof };
  await api(base + '/records/users', verified);
  await api(base + '/actions', verified, action(owner.id, 'suspend'), 409);
  await api(base + '/session', login, undefined, 403);
  await api(base + '/access', session(owner), undefined, 401);
  await api(base + '/access', session(seller), undefined, 403);
  await api(base + '/enroll', login, {}, 403);
  const second = await api('/auth/login', null, credentials);
  await api(base + '/session', { token: second.token, proof: access.proof }, undefined, 403);
  for (const patch of [
    { LOCAL_OWNER_PASSWORD_ONLY: 'false' },
    { BIND_HOST: '0.0.0.0' },
    { CLIENT_BASE_URL: 'https://example.test' },
    { NODE_ENV: 'staging' },
    { NODE_ENV: 'production' },
  ]) {
    Object.assign(process.env, settings, patch);
    assert.equal((await api(base + '/access', login)).access, undefined);
    await api(base + '/session', verified, undefined, 403);
  }
});
test('staging grants password access only to the pinned owner in the selected database', async (t) => {
  const settings = {
    NODE_ENV: 'staging',
    STAGING_OWNER_PASSWORD_ONLY: 'true',
    EXPECTED_DATABASE: database,
  };
  const previous = Object.keys(settings).map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);
  const password = randomUUID();
  owner.password = password;
  await owner.save();
  const login = await api('/auth/login', null, { email: owner.email, password });
  const { access } = await api(base + '/access', login);
  assert.equal(access?.passwordOnly, true);
  assert.equal(access.role, 'owner');
  const grant = { token: login.token, proof: access.proof };
  await api(base + '/session', grant);
  await api(base + '/records/users', grant);
  await api(base + '/session', login, undefined, 403);
  await api(base + '/access', session(owner), undefined, 401);
  await api(base + '/access', session(seller), undefined, 403);
  await api(base + '/enroll/', login, {}, 403);
  await api(base + '/verify', login, {}, 403);
  const analyst = await User.create({email:'preview-analyst@example.test', password, platformRole:'analyst'});
  const signedIn = await api('/auth/login', null, { email: analyst.email, password });
  assert.equal((await api(base + '/access', signedIn)).access, undefined);
  await api(base + '/session', signedIn, undefined, 403);
  for (const patch of [
    { STAGING_OWNER_PASSWORD_ONLY: 'false' },
    { EXPECTED_DATABASE: 'another_database' },
    { NODE_ENV: 'production' },
  ]) {
    Object.assign(process.env, settings, patch);
    const challenge = await api(base + '/access', login);
    assert.equal(challenge.access, undefined);
    assert.equal(challenge.enrolled, true);
    await api(base + '/session', grant, undefined, 403);
  }
});
test('roles, revocation, support privacy, moderation and complimentary access', async () => {
  const old = session(staff);
  await api(base + '/actions', auth, action(staff.id, 'role', 'support'));
  await api('/auth/me', old, undefined, 401);
  staff = await User.findById(staff.id);
  const helper = await enroll(staff);
  await api(base + '/records/tickets', helper);
  await api(base + '/plans', helper, undefined, 403);
  await api(base + '/plans', helper, {}, 403);
  await api(base + '/records/users', helper, undefined, 403);
  await api(base + '/actions', helper, action(seller.id, 'suspend'), 403);
  await api(base + '/actions', helper, action(store.id, 'change-plan', 'premium', { scope: seller.id }), 403);
  await api(base + '/actions', auth, action(staff.id, 'role', 'none'));
  await api(base + '/records/tickets', helper, undefined, 401);
  await api(base + '/actions', auth, action(store.id, 'pause-store'));
  await api('/api/public/indigo', null, undefined, 404);
  await api(base + '/actions', auth, action(store.id, 'resume-store'));
  await api(
    base + '/actions',
    auth,
    action(store.id, 'grant', 'premium', { until: new Date(Date.now() + 86400000).toISOString() }),
  );
  assert.equal((await api('/api/billing/me', session(seller))).status, 'complimentary');
  assert.equal((await recurring()).paid, 0);
  await api(base + '/actions', auth, action(store.id, 'revoke-grant'));
  await api(base + '/actions', auth, action(other.id, 'suspend'));
  await api('/auth/me', session(other), undefined, 401);
  await api(base + '/actions', auth, action(other.id, 'restore'));
  await api('/auth/me', session(other), undefined, 401);
});
test('only the owner can assign store access and restore automatic billing without changing payments', async () => {
  const user = await User.create({ email: 'managed@example.test' });
  const shop = await Store.create({ ownerId: user.id, name: 'Managed', slug: 'managed' });
  const login = session(user);
  const sub = await Subscription.create({
    userId: user.id, plan: 'basic', status: 'active', razorpaySubId: 'sub_managed',
    currentPeriodEnd: new Date(Date.now() + 86400000),
  });
  const body = (value, extra) => action(shop.id, 'change-plan', value, { scope: user.id, ...extra });
  const change = (value, extra, status) => api(base + '/actions', auth, body(value, extra), status);
  await api(base + '/actions', login, body('premium'), 403);
  await change('premium', { scope: seller.id }, 409);
  await change('premium', { confirm: store.id }, 400);
  await change('other', {}, 400);
  await api('/api/store/me', login, { manualPlan: 'premium' }, 400, 'PUT');
  assert.equal((await api('/api/billing/me', login)).plan, 'basic');
  for (const [plan, limit] of [['premium', null], ['basic', 100], ['free', 10]]) {
    await change(plan);
    const state = await api('/api/billing/me', login);
    assert.equal(state.plan, plan);
    assert.equal(state.status, 'manual');
    assert.equal(state.automaticPlan, 'basic');
    assert.equal(state.automaticStatus, 'active');
    assert.equal(state.basicCheckout || state.premiumCheckout, false);
    assert.equal((await api('/api/seller/overview', login)).limit, limit);
    assert.equal((await api('/api/seller/support', login)).plan, plan);
    assert.equal(Boolean(state.features.premiumTools), plan === 'premium');
    assert.equal((await api('/api/billing/me', session(seller))).plan, 'free');
    const found = await api(base + '/records/stores?q=managed', auth);
    assert.equal(found.rows[0].plan, plan);
    assert.equal(found.rows[0].planSource, 'manual');
  }
  await api('/api/billing/subscribe', login, {}, 409);
  await api('/api/billing/subscribe/premium', login, {}, 409);
  await change('automatic');
  const restored = await api('/api/billing/me', login);
  assert.equal(restored.plan, 'basic');
  assert.equal(restored.status, 'active');
  assert.deepEqual((await Subscription.findById(sub.id)).toObject(), sub.toObject());
  assert.equal(await PlatformAudit.countDocuments({ action: 'change-plan', storeId: shop._id, outcome: 'success' }), 4);
  await Subscription.deleteOne({ _id: sub._id });
  await Store.deleteOne({ _id: shop._id });
});
test('two buyers competing for the last unit, cancellation and transaction rollback', async () => {
  const shirt = await Product.create({
    name: 'Shirt',
    storeId: store.id,
    category: 'clothing',
    basePrice: 20,
    variants: [{ color: 'Black', colorHex: '#000000', sizes: [{ size: 'M', stock: 1, price: 20 }] }],
  });
  const item = { productId: shirt.id, color: 'Black', size: 'M', quantity: 1 };
  const delivery = {
    name: 'Test Buyer',
    phone: '9876543210',
    email: 'buyer@example.test',
    address: 'Example Street',
    city: 'Chennai',
    state: 'Tamil Nadu',
    pincode: '600001',
  };
  const buy = () =>
    fetch(url + '/api/public/indigo/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), delivery, items: [item] }),
    });
  const res = await Promise.all([buy(), buy()]);
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409]);
  const { orderId } = await res.find((r) => r.status === 201).json();
  const stock = async () => (await Product.findById(shirt.id)).variants[0].sizes[0].stock;
  assert.equal(await stock(), 0);
  for (let i = 0; i < 2; i++)
    await api('/api/seller/orders/' + orderId + '/status', session(seller), { status: 'cancelled' }, 200, 'PUT');
  assert.equal(await stock(), 1);
  await assert.rejects(
    persistOrder({
      storeId: store.id,
      checkoutRequestId: randomUUID(),
      paymentMethod: 'cod',
      items: [
        { ...item, price: 20 },
        { ...item, price: 20 },
      ],
      totalAmount: 40,
    }),
    { status: 409 },
  );
  assert.equal(await stock(), 1);
  assert.equal(await Order.countDocuments({ storeId: store.id }), 1);
  await api(base + '/actions', auth, action(shirt.id, 'hide'));
  assert.equal((await api('/api/public/indigo')).products.length, 0);
  await api(base + '/actions', auth, action(shirt.id, 'show'));
});
test('verified renewals, late events, refunds, merchant sales, free/test exclusions and CSV match', async () => {
  const second = await Store.create({ ownerId: other.id, slug: 'mint', name: 'Mint' });
  const end = new Date(Date.now() + 10 * 86400000),
    past = new Date(Date.now() - 86400000);
  const at = new Date();
  const baseLine = {
    mode: 'live',
    source: 'platform',
    userId: seller._id,
    storeId: store.id,
    plan: 'basic',
    kind: 'capture',
    amount: 29900,
    payment: 'p2',
    reference: 'p2',
    subscription: 'sub1',
    at,
    periodEnd: end,
  };
  await Subscription.create([
    { userId: seller.id, plan: 'basic', status: 'active', currentPeriodEnd: end, razorpaySubId: 'sub1' },
    { userId: other.id, plan: 'basic', status: 'active', currentPeriodEnd: past, razorpaySubId: 'sub2' },
  ]);
  await Promise.all([post(baseLine), post(baseLine)]);
  await post({ ...baseLine, kind: 'refund', amount: 900, reference: 'refund1' });
  await post({ ...baseLine, at: past, reference: 'p1', payment: 'p1', periodEnd: past });
  await post({ ...baseLine, source: 'merchant', reference: 'sale', storeId: second.id, amount: 100000 });
  await post({ ...baseLine, mode: 'sandbox', reference: 'fake' });
  await Order.create([
    { storeId: store.id, paymentMethod: 'simulation', totalAmount: 300 },
    { storeId: second.id, paymentMethod: 'cod', totalAmount: 50, status: 'delivered' },
  ]);
  const date = (d) => new Date(+d + 19800000).toISOString().slice(0, 10);
  const query = '?from=' + date(past) + '&to=' + date(at);
  const r = await api(base + '/report' + query, auth);
  assert.equal(r.total.net, 58900);
  assert.equal(r.total.merchant, 100000);
  assert.equal(r.total.delivered, 5000);
  assert.equal(r.mrr, 29900);
  assert.equal(r.arr, 358800);
  assert.equal(r.paid, 1);
  const exported = await api(base + '/export' + query, auth);
  assert.equal(exported.replaceAll('\r', ''), csv(r.series).replaceAll('\r', ''));
  assert.ok(csv([{ name: '=text' }]).includes("'=text"));
});

test('email verification and reset are one-use, purpose-bound and revoke previous sessions', async (t) => {
  const { sendChallenge, redeem } = await import('../services/mail.js');
  const user = await User.create({ email: 'verify@example.test', password: randomUUID() });
  const login = session(user);
  Object.assign(process.env, {
    CLIENT_BASE_URL: 'https://example.test',
    EMAIL_ENABLED: 'true',
    EMAIL_FROM: 'inspire@example.test',
    RESEND_API_KEY: randomUUID(),
  });
  let token;
  let messages = 0;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    if (address.startsWith(url)) return originalFetch(address, options);
    assert.equal(address, 'https://api.resend.com/emails');
    assert.ok(options.headers['Idempotency-Key']);
    token = JSON.parse(options.body).text.split('#')[1].split('=')[1];
    messages++;
    return { ok: true };
  });
  await sendChallenge(user, 'verify');
  await assert.rejects(redeem({ purpose: 'reset', token, password: randomUUID() }), { status: 400 });
  await redeem({ purpose: 'verify', token });
  await assert.rejects(redeem({ purpose: 'verify', token }), { status: 400 });
  assert.ok((await User.findById(user.id)).verifiedAt);
  await sendChallenge(user, 'reset');
  const password = randomUUID();
  await redeem({ purpose: 'reset', token, password });
  await assert.rejects(redeem({ purpose: 'reset', token, password }), { status: 400 });
  assert.ok(await (await User.findById(user.id)).matchPassword(password));
  await api('/auth/me', login, undefined, 401);
  await sendChallenge(owner, 'reset');
  assert.equal(messages, 2);
});

test('writing service restricts contact data, caps requests and sends only approved fields to a stub', async (t) => {
  const merchant = await User.create({ email: 'tools@example.test' });
  await Store.create({
    ownerId: merchant.id,
    name: 'Design',
    slug: 'design',
    grantPlan: 'premium',
    grantUntil: new Date(Date.now() + 86400000),
  });
  const draft = {
    tool: 'Product',
    language: 'English',
    tone: 'Warm',
    name: 'Tee',
    prompt: 'Cotton',
    category: '',
    material: '',
    color: '',
    size: '',
    features: '',
    audience: '',
    version: 0,
  };
  const path = '/api/seller/premium/ai';
  const account = session(merchant);
  process.env.AI_ENABLED = 'false';
  await api(path, account, draft, 503);
  Object.assign(process.env, {
    AI_ENABLED: 'true',
    OPENAI_API_KEY: randomUUID(),
    OPENAI_MODEL: 'fixture',
    AI_DAILY_LIMIT: '1',
  });
  let attempts = 0;
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    if (address.startsWith(url)) return original(address, options);
    assert.equal(address, 'https://api.openai.com/v1/responses');
    const sent = JSON.parse(options.body);
    assert.equal(sent.store, false);
    assert.deepEqual(JSON.parse(sent.input), draft);
    attempts++;
    return {
      ok: true,
      json: async () => ({ output: [{ content: [{ type: 'output_text', text: 'Cotton tee' }] }] }),
    };
  });
  await api(path, account, { ...draft, prompt: 'private@example.test' }, 400);
  assert.equal((await api(path, account, draft)).output, 'Cotton tee');
  await api(path, account, draft, 429);
  assert.equal(attempts, 1);
});

test('operations reflects a verified backup signal, stale orders and resolution', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { checkOperations, backupState } = await import('../services/operations.js');
  const dir = await mkdtemp(join(tmpdir(), 'inspire-observe-'));
  t.after(async () => {
    delete process.env.BACKUP_MARKER_FILE;
    await rm(dir, { recursive: true, force: true });
  });
  const marker = join(dir, 'timestamp');
  process.env.BACKUP_MARKER_FILE = marker;
  assert.equal(await backupState(), 'Signal missing');
  await writeFile(marker, new Date(Date.now() - 2 * 86400000).toISOString());
  const order = await Order.create({
    storeId: store.id,
    status: 'processing',
    paymentMethod: 'cod',
    totalAmount: 1,
  });
  await Order.updateOne(
    { _id: order.id },
    { $set: { updatedAt: new Date(Date.now() - 3 * 86400000) } },
    { timestamps: false },
  );
  await checkOperations();
  const issues = await api(base + '/records/operations?status=open', auth);
  assert.equal(issues.meta.backupSignal, 'Overdue');
  assert.equal(issues.meta.jobs, 'Running');
  assert.ok(issues.rows.find((r) => r.kind === 'orders-over-48h'));
  await writeFile(marker, new Date().toISOString());
  await Order.updateOne({ _id: order.id }, { $set: { status: 'delivered' } });
  await checkOperations();
  const cleared = await api(base + '/records/operations?status=open', auth);
  assert.equal(cleared.meta.backupSignal, 'Recent');
  assert.ok(!cleared.rows.some((r) => ['orders-over-48h', 'backup-signal'].includes(r.kind)));
});

test('owner catalog edits, sandbox checkout, retained renewals and custom plan limits', async t => {
  const original = { ...process.env };
  Object.assign(process.env, {
    BILLING_MODE: 'sandbox', RAZOR_TEST_API_KEY: 'rzp_test_catalog', RAZOR_KEY_SECRET: randomUUID(),
    RAZOR_WEBHOOK_SECRET: randomUUID(), RAZOR_BASIC_PLAN_ID: 'plan_default',
  });
  t.after(() => {
    for (const k of ['BILLING_MODE', 'RAZOR_TEST_API_KEY','RAZOR_KEY_SECRET','RAZOR_WEBHOOK_SECRET','RAZOR_BASIC_PLAN_ID']) {
      if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
    }
  });
  const { getRazorpay } = await import('../routes/checkout.js');
  const provider = getRazorpay();
  const plans = { plan_studio: 79900, plan_new: 89900, plan_default: 29900 };
  const created = [];
  t.mock.method(provider.plans, 'create', async body => {
    const id = 'plan_auto_' + (created.length + 1);
    created.push({ ...body, id });
    plans[id] = body.item.amount;
    return { id };
  });
  t.mock.method(provider.plans, 'fetch', async id => ({
    id, period: 'monthly', interval: 1, item: { currency: 'INR', amount: plans[id] },
  }));
  const remote = { id: 'sub_studio', status: 'created' };
  t.mock.method(provider.subscriptions, 'create', async body => Object.assign(remote, body));
  t.mock.method(provider.subscriptions, 'fetch', async () => remote);
  const path = base + '/plans';
  assert.equal((await api(path, auth)).automaticTestPlans, true);
  const publicOffers = async () => {
    const response = await fetch(url + '/api/billing/plans');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { plans } = await response.json();
    for (const plan of plans) {
      assert.deepEqual(Object.keys(plan).sort(), ['id', 'name', 'price', 'productLimit', 'templateCount', 'tier']);
    }
    return plans;
  };
  assert.deepEqual((await publicOffers()).map(p => [p.id, p.price, p.templateCount]),
    [['free', 0, 1], ['basic', 299, 6], ['premium', 699, 17]]);
  await api('/api/billing/me', null, undefined, 401);
  await api('/api/billing/plans', null, {}, 401);
  await api(path, null, undefined, 401);
  const user = await User.create({ email: 'studio@example.test' });
  const shop = await Store.create({ name: 'Studio', slug: 'studio', ownerId: user.id });
  const who = session(user);
  const create = { id: 'studio', name: 'Studio', tier: 'premium', productLimit: 1, listed: true,
    price: 799, providerId: 'plan_studio', create: true, revision: 0, reason: 'Small premium store' };
  await api(path, who, undefined, 403);
  await api(path, who, create, 403);
  await api(path, session(owner), create, 403);
  await api(path, auth, { ...create, productLimit: 0 }, 400);
  await api(path, auth, { ...create, id: 'free', tier: 'free', create: false }, 400);
  await api(path, auth, { ...create, providerId: 'plan_new' }, 503);
  await api(path, auth, create, 201);
  assert.deepEqual((await publicOffers()).at(-1), { id: 'studio', name: 'Studio', tier: 'premium',
    price: 799, productLimit: 1, templateCount: 17 });
  await api(path, auth, create, 409);
  const billing = () => api('/api/billing/me', who);
  const data = await billing();
  assert.equal(data.plans.at(-1).checkout, true);
  assert.equal(data.plans.at(-1).providerId, undefined);
  await api('/api/billing/subscribe/studio/0', who, {}, 409);
  await api('/api/billing/subscribe/studio/1', who, { price: 1 }, 400);
  await api('/api/billing/subscribe/studio/1', who, {});
  assert.equal(remote.plan_id, 'plan_studio');
  assert.equal((await billing()).plan, 'free');
  const edit = { ...create, create: false, revision: 1, price: 899, providerId: 'plan_new' };
  await api(path, auth, edit);
  await api(path, auth, edit, 409);
  assert.equal((await publicOffers()).at(-1).price, 899);
  assert.equal((await billing()).plans.at(-1).price, 799);
  const { syncWebhook } = await import('../services/billing.js');
  Object.assign(remote, { status: 'active', current_end: Math.floor(Date.now() / 1000) + 3600 });
  await syncWebhook({ ...remote, plan_id: 'plan_new' });
  assert.equal((await billing()).plan, 'free');
  await syncWebhook(remote);
  const current = await billing();
  assert.deepEqual([current.plan, current.subscriptionPrice, current.limit, current.features.premiumTools],
    ['studio', 799, 1, true]);
  assert.equal(current.plans.at(-1).price, 899);
  assert.equal((await api('/api/seller/website', who)).templates.length, 17);
  const product = { name: 'Bag', category: 'Blue', basePrice: 100 };
  await api('/api/seller/products', who, product, 201);
  await api('/api/seller/products', who, product, 402);
  await api(path, auth, { ...edit, revision: 2, listed: false });
  assert.equal((await publicOffers()).some(p => p.id === 'studio'), false);
  assert.equal((await billing()).plan, 'studio');
  assert.equal((await api('/api/billing/me', session(seller))).plans.some(p => p.id === 'studio'), false);
  await api(base + '/actions', auth, action(shop.id, 'change-plan', 'studio', { scope: user.id }), 400);
  assert.equal(await PlatformAudit.countDocuments({ action: 'edit-plan', target: 'studio', outcome: 'success' }), 2);
  const second = await User.create({ email: 'catalog@example.test' });
  await Store.create({ name: 'Catalog', slug: 'plan-catalog', ownerId: second.id });
  const next = session(second);
  await api('/api/billing/subscribe/studio/3', next, {}, 409);
  assert.equal(created.length, 0, 'manual IDs do not create plans');
  await api(path, auth, { ...edit, revision: 3, id: 'basic', name: 'Essential', tier: 'basic',
    productLimit: 80, price: 399, providerId: '' });
  const changed = (await api('/api/billing/me', next)).plans.find(p => p.id === 'basic');
  assert.deepEqual((await publicOffers()).find(p => p.id === 'basic'), {
    id: 'basic', name: 'Essential', tier: 'basic', price: 399, productLimit: 80, templateCount: 6,
  });
  assert.deepEqual([changed.name, changed.price, changed.productLimit, changed.checkout], ['Essential', 399, 80, true]);
  assert.equal((await api(path, auth)).items.find(p => p.id === 'basic').effectiveId, 'plan_auto_1');
  assert.equal(created[0].period, 'monthly');
  assert.equal(created[0].interval, 1);
  assert.deepEqual(created[0].item, { name: 'Essential', currency: 'INR', amount: 39900 });
  remote.id = 'sub_essential';
  remote.status = 'created';
  await api('/api/billing/subscribe/basic/4', next, {});
  assert.equal(remote.plan_id, 'plan_auto_1');

  const fresh = { ...create, id: 'plus', name: 'Plus', providerId: undefined, revision: 4, price: 399 };
  await api(path, who, fresh, 403);
  await api(path, auth, { ...fresh, revision: 3 }, 409);
  await api(path, auth, { ...fresh, name: 'Essential' }, 409);
  assert.equal(created.length, 1);
  assert.equal((await api(path, auth, fresh, 201)).testPlanLinked, true);
  const latest = async () => (await api(path, auth)).items.at(-1);
  assert.equal((await latest()).effectiveId, 'plan_auto_2', 'equal prices on different offers stay separate');
  const update = { ...fresh, create: false, revision: 5, name: 'Plus Pro', productLimit: 33 };
  await api(path, auth, update);
  assert.equal((await latest()).effectiveId, 'plan_auto_2');
  assert.equal(created.length, 2, 'metadata edits keep the existing ID');
  // Older editors resend the original ID even when the price changed.
  await api(path, auth, { ...update, revision: 6, price: 999, providerId: 'plan_auto_2' });
  assert.equal((await latest()).effectiveId, 'plan_auto_3');
  assert.equal(plans.plan_auto_3, 99900);
  await api(path, auth, { ...update, revision: 7 });
  assert.equal((await latest()).effectiveId, 'plan_auto_2');
  assert.equal(created.length, 3, 'returning to a previous price reuses the verified plan');
  await api(path, auth, { ...update, id: 'basic', tier: 'basic', name: 'Basic', price: 299, revision: 8 });
  assert.equal((await api(path, auth)).items.find(p => p.id === 'basic').effectiveId, 'plan_default');
  assert.equal(created.length, 3);
  const old = await Subscription.findOne({ userId: second.id });
  assert.deepEqual([old.providerPlanId, old.monthlyPrice], ['plan_auto_1', 399]);
  const free = { ...update, tier: 'free', name: 'Free', id: 'free', revision: 9, price: 0 };
  await api(path, auth, free);
  assert.equal(created.length, 3);
});

test('automatic test plans recover provider failures, preserve the catalog and serialize duplicate saves', async t => {
  const testEnv = {
    BILLING_MODE: 'sandbox', RAZOR_TEST_API_KEY: 'rzp_test_recovery', RAZOR_KEY_SECRET: randomUUID(),
    RAZOR_WEBHOOK_SECRET: randomUUID(),
  };
  const original = { ...process.env };
  Object.assign(process.env, testEnv);
  t.after(() => {
    for (const k of Object.keys(testEnv)) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });
  const { getRazorpay } = await import('../routes/checkout.js');
  const provider = getRazorpay();
  const path = base + '/plans';
  const list = () => api(path, auth);
  const initial = await list();
  const draft = { id: 'recovery', name: 'Recovery', tier: 'basic', productLimit: 15, listed: true,
    price: 350, create: true, revision: initial.revision, reason: 'Automatic checkout test' };
  const rows = [];
  let behavior = 'reject';
  t.mock.method(provider.plans, 'create', async body => {
    if (behavior === 'reject') throw { statusCode: 400, error: 'private-provider-message' };
    const entry = { id: 'plan_recover_' + rows.length, ...body };
    rows.push(entry);
    if (behavior === 'timeout') throw new Error('private-provider-message');
    return entry;
  });
  t.mock.method(provider.plans, 'all', async () => ({ items: rows }));
  t.mock.method(provider.plans, 'fetch', async id => {
    const entry = rows.find(p => p.id === id);
    return behavior === 'mismatch' ? { ...entry, interval: 2 } : entry;
  });
  process.env.RAZOR_WEBHOOK_SECRET = '';
  await api(path, auth, draft, 503);
  process.env.RAZOR_WEBHOOK_SECRET = testEnv.RAZOR_WEBHOOK_SECRET;
  assert.equal(provider.plans.create.mock.callCount(), 0);
  assert.doesNotMatch((await api(path, auth, draft, 502)).error, /private-provider-message/);
  behavior = 'timeout';
  assert.doesNotMatch((await api(path, auth, draft, 503)).error, /private-provider-message/);
  assert.deepEqual(await list(), initial);
  behavior = 'mismatch';
  await api(path, auth, draft, 503);
  assert.deepEqual(await list(), initial);
  behavior = 'ok';
  await api(path, auth, draft, 201);
  assert.equal(rows.length, 1);
  assert.equal((await list()).items.at(-1).effectiveId, rows[0].id);
  const edit = { ...draft, create: false, price: 420, revision: initial.revision + 1 };
  const originalLink = await list();
  behavior = 'reject';
  await api(path, auth, edit, 502);
  assert.deepEqual(await list(), originalLink, 'failed reprice preserves the price, revision and checkout link');
  behavior = 'ok';
  const submit = () => fetch(url + path, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.token,
      'x-platform-proof': auth.proof }, body: JSON.stringify(edit),
  }).then(r => r.status);
  assert.deepEqual((await Promise.all([submit(), submit()])).sort(), [200, 409]);
  assert.equal(rows.length, 2);
  assert.equal((await list()).items.at(-1).effectiveId, rows[1].id);
  process.env.BILLING_MODE = 'off';
  assert.equal((await list()).automaticTestPlans, false);
  await api(path, auth, { ...draft, id: 'manual', name: 'Manual', revision: edit.revision + 1 }, 201);
  assert.equal(rows.length, 2);
  assert.equal((await list()).items.at(-1).effectiveId, '');
});

test('owner videos are sanitized, gated to eligible sellers and removable', async () => {
  const path = base + '/guides';
  const item = { id: 'product', url: 'https://youtu.be/guideVideo1?si=other' };
  await api(path, session(seller), item, 403);
  await api(path, session(owner), item, 403);
  await api(path, auth, { ...item, url: 'https://www.youtube.com.example.test/watch?v=guideVideo1' }, 400);
  await api(path, auth, { ...item, id: 'unknown' }, 400);
  assert.equal((await api(path, auth, item)).video, 'guideVideo1');
  const product = async () => (await api('/api/seller/guide', session(seller))).topics.find(t => t.id === 'product');
  assert.equal((await product()).video, 'guideVideo1');
  await api(path, auth, { ...item, url: '' });
  assert.equal((await product()).video, undefined);
  assert.equal(await PlatformAudit.countDocuments({ action:'guide.video', target:'product' }), 2);
});

test('seller progress follows store ownership, actual publishing, plan and first purchase', async () => {
  const path = '/api/seller/guide';
  const merchant = await User.create({email:'guide@example.test'});
  const me = session(merchant);
  const confirm = { step:'share', completed:true };
  await api(path, null, undefined, 401);
  assert.deepEqual((await api(path, me)).topics.map(t=>t.id), ['create']);
  await api(path, me, confirm, 404, 'PUT');
  const shop = await Store.create({ownerId:merchant._id, slug:'guide', name:'Example Store'});
  const read = async () => Object.fromEntries((await api(path, me)).topics.map(t=>[t.id,t]));
  const free = await read();
  assert.equal(free.product.done, false);
  assert.equal(free.payments, undefined);
  assert.equal(free.shipping, undefined);
  assert.equal(free.create.done, true);
  await api(path, me, {step:'product', completed:true}, 400, 'PUT');
  await api(path, me, {...confirm,storeId:store.id}, 400,'PUT');
  await api(path, me, confirm, 200,'PUT');
  await api(path, me, {step:'checkout',completed:true}, 200,'PUT');
  assert.equal((await read()).share.done, true);
  assert.equal((await read()).checkout.done, true);
  assert.equal((await api(path,session(seller))).topics.find(t=>t.id==='share').done,false);
  await Store.updateOne({_id:shop.id},{$set:{slug:'new-link',manualPlan:'premium'}});
  await Product.create({storeId:shop.id,name:'Guide product',basePrice:10,category:'books'});
  await Order.create({storeId:shop.id,totalAmount:10});
  const content = await mongoose.models.StoreContent.create({storeId:shop.id});
  const premium = await read();
  assert.equal(premium.share.done,false);
  assert.equal(premium.checkout.done,false);
  assert.equal(premium.product.done,true);
  assert.equal(premium.website.done,false);
  assert.ok(premium.payments && premium.domain && premium.shipping && premium.processing && premium.delivery);
  await mongoose.models.StoreContent.updateOne({_id:content._id},{$set:{lastPublishedAt:new Date()}});
  assert.equal((await read()).website.done,true);
  await api(path, me, confirm, 200, 'PUT');
  await api(path, me, {...confirm,completed:false}, 200, 'PUT');
  assert.equal((await read()).share.done,false);
});

test('seller AI uses scoped instructions, handles errors, and never forwards account or order records', async t => {
  const path = '/api/seller/guide/chat';
  const guideUser = await User.create({email:'guide-ai@example.test'});
  const me = session(guideUser);
  await Store.create({ownerId:guideUser._id,slug:'private-identifier',name:'Private Business'});
  const original = globalThis.fetch;
  const question = {question:'How can I add a size?'};
  const old = { AI_ENABLED:process.env.AI_ENABLED, OPENAI_API_KEY:process.env.OPENAI_API_KEY, OPENAI_MODEL:process.env.OPENAI_MODEL, AI_DAILY_LIMIT:process.env.AI_DAILY_LIMIT };
  t.after(() => { for (const [key,value] of Object.entries(old)) if(value === undefined) delete process.env[key]; else process.env[key]=value; });
  process.env.AI_ENABLED = 'false';
  await api(path,me,question,503);
  Object.assign(process.env,{AI_ENABLED:'true',OPENAI_MODEL:'example',OPENAI_API_KEY:randomUUID(),AI_DAILY_LIMIT:'3'});
  let calls = 0;
  let reply = {id:'product',answer:'Choose a color and add a size.'};
  t.mock.method(globalThis,'fetch',async (address,options) => {
    if(address.startsWith(url)) return original(address,options);
    calls++;
    assert.equal(address,'https://api.openai.com/v1/responses');
    const sent=JSON.parse(options.body);
    assert.equal(sent.store,false);
    assert.doesNotMatch(sent.input,/private-identifier|Private Business|example.test|shipping|courier tracking/i);
    assert.deepEqual(JSON.parse(sent.input).guides.map(g=>g.id),['create','product','website','checkout','share']);
    if(!reply) throw Error('offline');
    return Response.json({output:[{content:[{type:'output_text',text:JSON.stringify(reply)}]}]});
  });
  await api(path,me,{question:'Call me on +91 99999 99999'},400);
  assert.equal(calls,0);
  assert.deepEqual(await api(path,me,question),reply);
  reply={id:'shipping',answer:'You have a shipment.'};
  assert.deepEqual(await api(path,me,question),{fallback:true});
  reply=null;
  await api(path,me,question,503);
  reply={id:'product',answer:'Add a size.'};
  assert.deepEqual(await api(path,me,question),reply);
  await api(path,me,question,429);
  assert.equal(calls,4);
});
