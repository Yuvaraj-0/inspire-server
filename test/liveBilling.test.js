import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { preparePlans, validateSettings } from '../scripts/live-billing.mjs';
import { validateHost } from '../config/release.js';

const values = {
  RAZOR_LIVE_ACCOUNT: 'testmerchant012',
  RAZOR_LIVE_KEY_ID: 'rzp_live_fixture',
  RAZOR_LIVE_SECRET: randomUUID(), RAZOR_LIVE_WEBHOOK_SECRET: randomUUID(),
};
const host = { ...values, NODE_ENV: 'production', BILLING_MODE: 'live',
  RAZOR_BASIC_PLAN_ID: 'plan_basic', RAZOR_PREMIUM_PLAN_ID: 'plan_premium',
  CLIENT_BASE_URL: 'https://example.test', API_ORIGIN: 'https://api.example.test',
  JWT_SECRET: randomUUID(), PLATFORM_MFA_KEY: randomUUID(),
  MONGODB_URI: 'mongodb://localhost/billing', EXPECTED_DATABASE: 'billing' };

function fixturePlan(id, amount, name) {
  return { id, period: 'monthly', interval: 1, item: { name, amount, currency: 'INR', active: true } };
}

test('live billing refuses test keys, unsafe environments, identical plans and shared secrets', () => {
  validateHost(host);
  for (const patch of [
    { NODE_ENV: 'staging' }, { EXPECTED_DATABASE: 'inspire_staging' }, { RAZOR_LIVE_KEY_ID: 'rzp_test_fixture' },
    { RAZOR_PREMIUM_PLAN_ID: host.RAZOR_BASIC_PLAN_ID }, { RAZOR_LIVE_WEBHOOK_SECRET: host.RAZOR_LIVE_SECRET },
    { RAZOR_LIVE_ACCOUNT: '' }, { RAZOR_TEST_API_KEY: 'rzp_test_another' },
  ]) assert.throws(() => validateHost({ ...host, ...patch }));
  assert.throws(() => validateSettings({ ...values, RAZOR_LIVE_KEY_ID: 'rzp_test_fixture' }));
});

test('setup is read-only by default, skips unrelated plans, verifies both prices and recovers on rerun', async () => {
  const plans = [fixturePlan('plan_other', 29900, 'Other store'), fixturePlan('plan_premium', 69900, 'TechVStore Premium')];
  const api = {
    all: async () => ({ items: plans }),
    fetch: async id => plans.find(p => p.id === id),
    create: async body => {
      assert.equal(body.item.amount, 29900);
      const plan = { id: 'plan_basic', ...body };
      plans.push(plan);
      return plan;
    },
  };
  const saved = {};
  await preparePlans(api, values);
  assert.equal(plans.length, 2);
  await assert.rejects(preparePlans(api, { ...values, RAZOR_PREMIUM_PLAN_ID: 'plan_other' }, true), /monthly INR/);
  assert.equal(plans.length, 2);
  await preparePlans(api, values, true, (field, id) => { saved[field] = id; });
  assert.deepEqual(saved, { RAZOR_BASIC_PLAN_ID: 'plan_basic', RAZOR_PREMIUM_PLAN_ID: 'plan_premium' });
  await preparePlans(api, values, true);
  assert.equal(plans.length, 3);
  plans.push(fixturePlan('plan_second', 69900, 'TechVStore Premium'));
  await assert.rejects(preparePlans(api, values, true), /Multiple matching/);
});

test('simulated live checkout activates Basic and Premium and posts a single platform capture per payment', async t => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536 && ![27017,27288].includes(port));
  const db = 'livecheck_' + randomUUID().replaceAll('-', '');
  Object.assign(process.env, host, {
    DOTENV_CONFIG_PATH: '/dev/null', GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
    MONGODB_URI: 'mongodb://127.0.0.1:' + port + '/' + db, EXPECTED_DATABASE: db,
    RAZORPAY_PARTNER_MODE: 'off', DEV_PLAN_SWITCHING: 'false',
  });
  const { app } = await import('../server.js');
  const { billingProvider } = await import('../services/platformBilling.js');
  const { signToken } = await import('../middleware/auth.js');
  const { User, Store, PlatformLedger } = mongoose.models;
  const remote = billingProvider();
  const subscriptions = new Map();
  const payments = new Map();
  remote.plans.fetch = async id => fixturePlan(id, id === 'plan_basic' ? 29900 : 69900, 'Test');
  remote.subscriptions.create = async input => {
    const sub = { ...input, id: 'sub_' + randomUUID(), status: 'created' };
    subscriptions.set(sub.id, sub);
    return sub;
  };
  remote.subscriptions.fetch = async id => subscriptions.get(id);
  remote.payments.fetch = async id => payments.get(id);
  await mongoose.connect(process.env.MONGODB_URI);
  let listener;
  t.after(async () => {
    listener?.closeAllConnections();
    if (listener) await new Promise(done => listener.close(done));
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  listener = await new Promise(done => { const server = app.listen(0, '127.0.0.1', () => done(server)); });
  const url = 'http://127.0.0.1:' + listener.address().port + '/api/billing';
  for (const [tier, amount] of [['basic', 29900], ['premium', 69900]]) {
    const owner = await User.create({ email: tier + '@example.test' });
    const store = await Store.create({ ownerId: owner.id, slug: tier + '-shop', name: tier });
    const headers = { Authorization: 'Bearer ' + signToken(owner.id) };
    const state = async () => (await fetch(url + '/me', { headers })).json();
    const initial = await state();
    assert.equal(initial.billingMode, 'live');
    assert.equal(initial[tier + 'Checkout'], true);
    const checkout = await fetch(url + '/subscribe/' + tier + '/0', { method: 'POST', headers });
    assert.equal(checkout.status, 200);
    const { subscriptionId, key } = await checkout.json();
    assert.equal(key, host.RAZOR_LIVE_KEY_ID);
    const subscription = subscriptions.get(subscriptionId);
    assert.equal(subscription.plan_id, 'plan_' + tier);
    assert.equal((await state()).plan, 'free');
    Object.assign(subscription, { status: 'active', current_end: Math.floor(Date.now() / 1000) + 86400 });
    const payment = { id: 'pay_' + tier, amount, currency: 'INR', status: 'captured' };
    payments.set(payment.id, payment);
    const notify = async account_id => {
      const body = JSON.stringify({ account_id, event: 'subscription.charged', created_at: 1700000000,
        payload: { subscription: { entity: subscription }, payment: { entity: payment } } });
      const signature = createHmac('sha256', host.RAZOR_LIVE_WEBHOOK_SECRET).update(body).digest('hex');
      return (await fetch(url + '/webhook', { method: 'POST', body,
        headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature } })).status;
    };
    assert.equal(await notify('acc_wrong'), 403);
    assert.equal((await state()).plan, 'free');
    assert.equal(await notify('acc_' + host.RAZOR_LIVE_ACCOUNT), 200);
    assert.equal(await notify('acc_' + host.RAZOR_LIVE_ACCOUNT), 200);
    assert.equal((await state()).plan, tier);
    const rows = await PlatformLedger.find({ kind: 'capture', storeId: store.id });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].amount, amount);
    assert.equal(rows[0].mode, 'live');
    assert.equal(rows[0].source, 'platform');
  }
});
