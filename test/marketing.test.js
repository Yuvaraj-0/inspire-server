import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import twilio from 'twilio';

const database = 'marketing_' + randomUUID().replaceAll('-', '');
const sender = '+12025550110', sid = 'AC' + 'a'.repeat(32), secret = randomUUID();
const origin = 'https://api.example.test';
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'test', JWT_SECRET: randomUUID(),
  DEV_PLAN_SWITCHING: 'false', CLIENT_BASE_URL: 'https://shop.example.test', API_ORIGIN: origin,
  EMAIL_ENABLED: 'true', EMAIL_FROM: 'shop@example.test', RESEND_API_KEY: randomUUID(),
  RECOVERY_EMAIL_ENABLED: 'true', MARKETING_EMAIL_ENABLED: 'true',
  WHATSAPP_MARKETING_ENABLED: 'true', TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: secret,
  TWILIO_CONTENT_SID: 'HX' + 'b'.repeat(32), TWILIO_WHATSAPP_FROM: sender,
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { maintain } = await import('../services/jobs.js');
const { processBroadcasts } = await import('../premium/broadcasts.js');
const { User, Store, Product, Recovery, Broadcast } = mongoose.models;
const campaigns = '/api/seller/premium/broadcasts', shop = '/api/public/linen';
const marketing = shop + '/account/marketing';
const request = globalThis.fetch, emails = [], messages = [];
let http, url, seller, other, buyer, second, unverified, free, store;
let rejecting = false;
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/' + database);
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  http = await new Promise(resolve => {
    const local = app.listen(0, '127.0.0.1', () => resolve(local));
  });
  url = 'http://127.0.0.1:' + http.address().port;
  globalThis.fetch = async (dest, options) => {
    if (dest === 'https://api.resend.com/emails') emails.push(JSON.parse(options.body));
    else if (dest === 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json')
      messages.push(Object.fromEntries(options.body));
    else throw Error('Unexpected external request');
    return Response.json({ id: randomUUID(), sid: 'SM' + randomUUID() }, { status: rejecting ? 503 : 200 });
  };
  [seller, other, buyer, second, free, unverified] = await User.create(
    ['seller', 'other', 'buyer', 'second', 'free', 'unknown'].map(name => ({
      email: name + '@example.test', verifiedAt: name === 'unknown' ? undefined : new Date(),
    })),
  );
  store = await Store.create({ slug: 'linen', name: 'Linen', ownerId: seller.id, manualPlan: 'premium' });
  await Store.create({ slug: 'tote', name: 'Tote', ownerId: other.id, manualPlan: 'premium' });
  await Store.create({ slug: 'starter', name: 'Starter', ownerId: free.id });
});
after(async () => {
  globalThis.fetch = request;
  if (http) await new Promise(resolve => http.close(resolve));
  if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
async function api(path, user, body, method = body ? 'POST' : 'GET', status = 200) {
  const r = await request(url + path, { method, headers: {
    'Content-Type': 'application/json', ...(user && { Authorization: 'Bearer ' + signToken(user.id) }),
  }, body: body && JSON.stringify(body) });
  const data = await r.json();
  assert.equal(r.status, status, method + ' ' + path + ' ' + (data.error || ''));
  return data;
}
const offers = (user, channel, consent = true, status = 200) =>
  api(marketing, user, { channel, consent }, 'PUT', status);
const draft = channel => ({ name: 'Weekend', channel, subject: channel === 'email' ? 'Offer' : '', message: 'New designs' });
async function create(channel = 'email') {
  const { id } = await api(campaigns, seller, draft(channel), 'POST', 201);
  const data = await api(campaigns, seller);
  const row = data.rows.find(c => c._id === id);
  assert.ok(!row.pending && !row.ownerId);
  return { id, path: campaigns + '/' + id, confirm: { ...data[channel], revision: row.updatedAt } };
}
test('verified recovery respects delay, sends one coupon reminder and supports restore and opt-out', async () => {
  const item = await Product.create({ storeId: store.id, name: 'Scarf', category: 'Wraps', basePrice: 799 });
  const cart = { consent: true, items: [{ productId: item.id, quantity: 2 }] };
  await api('/api/seller/premium/recovery', seller, { delay: 10, incentive: 'SAVE10' }, 'PUT');
  await api(shop + '/premium/recovery', buyer, cart, 'PUT');
  await api(shop + '/premium/recovery', unverified, cart, 'PUT');
  await maintain();
  assert.equal(emails.length, 0);
  await Recovery.updateMany({ storeId: store.id }, { $set: { last: new Date(Date.now() - 700000) } });
  await Promise.all([maintain(), maintain()]);
  assert.equal(emails.length, 1);
  const mail = emails.pop();
  assert.deepEqual(mail.to, [buyer.email]);
  assert.match(mail.text, /Scarf × 2/);
  assert.match(mail.text, /SAVE10/);
  const token = mail.text.match(/\/s\/linen\/cart\?resume=(\w+)/)[1];
  const restore = shop + '/premium/restore';
  await api(restore, second, { token }, 'POST', 404);
  assert.equal((await api(restore, buyer, { token })).items[0].quantity, 2);
  await api(restore, buyer, { token }, 'POST', 404);
  await api('/auth/email/confirm', null, { purpose: 'unsubscribe', token: mail.text.match(/#unsubscribe=(\w+)/)[1] });
  assert.equal((await api(shop + '/premium/recovery', buyer)).consent, false);
  assert.equal((await api(campaigns, seller)).email.count, 0);
});
test('consent, isolation, draft validation and concurrent email jobs keep recipients separate', async () => {
  await api(campaigns, null, null, 'GET', 401);
  await api(campaigns, free, null, 'GET', 403);
  await offers(unverified, 'email', true, 403);
  await offers(buyer, 'email');
  await offers(buyer, 'email');
  await offers(second, 'email');
  await api('/api/public/tote/account/marketing', seller, { channel: 'email', consent: true }, 'PUT');
  await api(campaigns, seller, { ...draft('email'), to: ['buyer@example.test'] }, 'POST', 400);
  const { id, path, confirm } = await create();
  assert.equal(confirm.count, 2);
  const foreign = await api(campaigns, other);
  assert.equal(foreign.email.count, 1);
  assert.deepEqual(foreign.rows, []);
  await api(path, other, draft('email'), 'PUT', 404);
  await api(path + '/queue', other, confirm, 'POST', 404);
  await api(path + '/queue', seller, { ...confirm, count: 1 }, 'POST', 409);
  await api(path + '/queue', seller, confirm);
  await api(path + '/queue', seller, confirm, 'POST', 409);
  await offers(second, 'email', false);
  await Promise.all([processBroadcasts(), processBroadcasts()]);
  const row = await Broadcast.findById(id);
  assert.deepEqual([row.state, row.accepted, row.skipped], ['finished', 1, 1]);
  assert.equal(emails.length, 1);
  const mail = emails.pop();
  assert.deepEqual(mail.to, [buyer.email]);
  assert.match(mail.text, /New designs/);
  assert.match(mail.text, /\/s\/linen\/products/);
  const stop = mail.headers['List-Unsubscribe'].slice(1, -1).replace(origin, url);
  assert.equal((await request(stop)).status, 200);
  assert.equal((await api(campaigns, seller)).email.count, 1);
  assert.equal((await request(stop, { method: 'POST', headers: { origin } })).status, 200);
  assert.equal((await api(campaigns, seller)).email.count, 0);
  assert.equal((await api(campaigns, other)).email.count, 1);
});
test('WhatsApp requires signed confirmation, uses template variables and honors STOP', async () => {
  const { link } = await offers(buyer, 'whatsapp');
  const hook = '/api/marketing/whatsapp';
  const inbound = async (Body, signed = true) => {
    const data = { Body, From: 'whatsapp:+12025550113', To: 'whatsapp:' + sender, AccountSid: sid };
    const signature = signed ? twilio.getExpectedTwilioSignature(secret, origin + hook, data) : 'invalid';
    return (await request(url + hook, { method: 'POST', headers: { 'X-Twilio-Signature': signature },
      body: new URLSearchParams(data) })).status;
  };
  const join = new URL(link).searchParams.get('text');
  assert.equal(await inbound(join, false), 403);
  assert.equal((await api(campaigns, seller)).whatsapp.count, 0);
  assert.equal(await inbound(join), 200);
  assert.deepEqual((await api(marketing, buyer)).subscribed, ['whatsapp']);
  const { path, confirm } = await create('whatsapp');
  await api(path + '/queue', seller, confirm);
  await processBroadcasts();
  assert.equal(messages.length, 1);
  const message = messages.pop();
  assert.equal(message.To, 'whatsapp:+12025550113');
  assert.equal(message.ContentSid, process.env.TWILIO_CONTENT_SID);
  assert.deepEqual(Object.values(JSON.parse(message.ContentVariables)),
    ['Linen', 'New designs', 'https://shop.example.test/s/linen/products']);
  assert.equal(await inbound('STOP'), 200);
  assert.equal(await inbound(join), 200);
  assert.equal((await api(campaigns, seller)).whatsapp.count, 0);
});
test('scheduled campaigns send individual emails to each subscriber once when due', async () => {
  await offers(buyer, 'email');
  await offers(second, 'email');
  const { id, path, confirm } = await create();
  await api(path + '/queue', seller, { ...confirm, scheduled: new Date(Date.now() + 60000).toISOString() });
  await maintain();
  assert.equal(emails.length, 0);
  await Broadcast.updateOne({ _id: id }, { $set: { scheduled: new Date(Date.now() - 1) } });
  await Promise.all([maintain(), maintain()]);
  assert.equal((await Broadcast.findById(id)).accepted, 2);
  assert.deepEqual(emails.map(m => m.to).sort(), [[buyer.email], [second.email]]);
  assert.notEqual(emails[0].headers['List-Unsubscribe'], emails[1].headers['List-Unsubscribe']);
  emails.length = 0;
  await offers(second, 'email', false);
  await offers(buyer, 'email', false);
});
test('delivery settings keep drafts available, previews separate and live sends disabled without credentials', async () => {
  const old = { ...process.env };
  try {
    await offers(buyer, 'email');
    const { path, confirm } = await create();
    delete process.env.RESEND_API_KEY;
    delete process.env.TWILIO_AUTH_TOKEN;
    const status = await api(campaigns, seller);
    assert.equal(status.email.mode, 'off');
    assert.equal(status.whatsapp.mode, 'off');
    assert.equal((await api(shop + '/premium/recovery', buyer)).delivery, false);
    await api(path + '/queue', seller, confirm, 'POST', 503);
    await offers(second, 'whatsapp', true, 503);
    Object.assign(process.env, { ...old, NODE_ENV: 'development', DEV_PLAN_SWITCHING: 'true' });
    assert.equal((await api(campaigns, seller)).email.count, 0);
    await offers(second, 'email');
    await api(path + '/queue', seller, confirm, 'POST', 409);
    const preview = await create();
    await api(preview.path + '/queue', seller, preview.confirm);
    assert.equal((await Broadcast.findById(preview.id)).simulated, 1);
    assert.equal(emails.length, 0);
    assert.equal(messages.length, 0);
  } finally {
    Object.assign(process.env, old);
  }
  assert.deepEqual((await api(marketing, second)).subscribed, []);
  await offers(buyer, 'email', false);
});
test('scheduling, cancellation, provider failures and account changes do not replay submissions', async () => {
  await offers(buyer, 'email');
  const future = await create();
  await api(future.path + '/queue', seller, { ...future.confirm, scheduled: new Date(Date.now() + 60000).toISOString() });
  await processBroadcasts();
  assert.equal((await Broadcast.findById(future.id)).state, 'queued');
  await api(future.path + '/cancel', seller, {});
  assert.equal((await Broadcast.findById(future.id)).state, 'cancelled');
  const fail = await create();
  await api(fail.path + '/queue', seller, fail.confirm);
  rejecting = true;
  await processBroadcasts();
  rejecting = false;
  await processBroadcasts();
  assert.equal((await Broadcast.findById(fail.id)).failed, 1);
  const paused = await create();
  await api(paused.path + '/queue', seller, paused.confirm);
  await Store.updateOne({ _id: store.id }, { $set: { manualPlan: 'free' } });
  await processBroadcasts();
  assert.equal((await Broadcast.findById(paused.id)).state, 'stopped');
  await offers(buyer, 'email', false);
  assert.equal(emails.length, 1);
});
