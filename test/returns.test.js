import { before, after, test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import sharp from 'sharp';

Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID() });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { deadline, hashKey } = await import('../services/returnTerms.js');
const { Store, User, Product, Order, ReturnPhoto } = mongoose.models;
const root = '/api/public/atelier',
  web = '/api/seller/website',
  inbox = '/api/seller/returns';
const delivery = {
  name: 'Kai',
  address: 'Example Lane',
  city: 'Chennai',
  state: 'Tamil Nadu',
  phone: '9876543210',
  email: 'buyer@example.test',
  pincode: '600001',
};
const draft = {
  policies: { returnPolicy: { enabled: true, heading: 'Returns', content: 'Keep the packaging.' } },
  returns: {
    configured: true,
    returns: 14,
    exchanges: 7,
    shipping: { standard: { payer: 'deduction', fee: 50 } },
  },
};
let base, server, owner, foreign, buyer, other, store, p;
async function api(path, auth, data, expected = 200, method = data ? 'POST' : 'GET') {
  const file = data instanceof FormData;
  const r = await fetch(base + path, {
    method,
    headers: { ...(file ? {} : { 'Content-Type': 'application/json' }), ...(auth && { Authorization: auth }) },
    body: file ? data : JSON.stringify(data),
  });
  const body = await r.json();
  if (expected === null) return r.status;
  assert.equal(r.status, expected, path + ' ' + (body.error || ''));
  if (expected >= 400) assert.equal(typeof body.error, 'string');
  return body;
}
async function person(email, slug) {
  const user = await User.create({ email: email + '@example.test', googleId: randomUUID() });
  if (slug) await Store.create({ name: slug, slug, ownerId: user.id, whatsapp: '9876543210' });
  return 'Bearer ' + signToken(user.id);
}
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/returns_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  owner = await person('owner', 'atelier');
  foreign = await person('foreign', 'otherstore');
  buyer = await person('buyer');
  other = await person('other');
  store = await Store.findOne({ slug: 'atelier' });
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + server.address().port;
  p = await api(
    '/api/seller/products',
    owner,
    {
      name: 'Linen',
      category: 'Shirts',
      basePrice: 500,
      variants: [
        {
          color: 'Blue',
          colorHex: '#123456',
          sizes: [
            { size: 'S', stock: 40, price: 500 },
            { size: 'M', stock: 1, price: 500 },
            { size: 'XL', stock: 2, price: 600 },
          ],
        },
      ],
    },
    201,
  );
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
const seller = (id) => inbox + '/orders/' + id;
const customer = (id) => root + '/account/orders/' + id + '/returns';
const line = { quantity: 1, reason: 'mind', message: 'Please return', remedy: 'refund' };
const send = (body = {}) => ({ ...body, requestId: randomUUID() });
async function purchase(quantity = 1, extra = {}, user = buyer) {
  const items = [{ productId: p.id, color: 'Blue', size: 'S', quantity }];
  const input = send({ delivery, items, ...extra });
  const quote = await api(root + '/checkout/quote', user, { items: input.items, coupon: input.coupon });
  const receipt = await api(root + '/orders', user, { ...input, quoteId: quote.quoteId }, 201);
  const id = receipt.orderId;
  await api('/api/seller/orders/' + id + '/status', owner, { status: 'delivered' }, 200, 'PUT');
  const details = await api(seller(id), owner);
  return { id, receipt, details, body: { ...line, lineId: details.lines[0].lineId } };
}
const cmd = (path, auth, c, a, data = {}, expected = 200) =>
  api(path + '/' + c.id + '/' + a, auth, send({ ...data, version: c.version }), expected);
const approve = { quantity: 1, returnless: false, message: 'Approved one. Return the item in a box.' };
const shipment = { courier: 'Example', number: '1234', url: 'https://example.test/parcel' };
const stock = async (i) => (await Product.findById(p.id)).variants[0].sizes[i].stock;

test('IST inclusive deadlines, weekends, validated settings and immutable purchase rules', async () => {
  assert.equal(deadline('2026-01-01T18:30:00Z', 7).toISOString(), '2026-01-09T18:29:59.999Z');
  assert.equal(deadline('2026-01-02T10:00Z', 1, true).toISOString(), '2026-01-05T18:29:59.999Z');
  for (const invalid of [
    { configured: true },
    { minimum: 20, maximum: 1 },
    { shipping: { standard: { fee: -1 } } },
  ])
    await api(web + '/publish', owner, { draft: { returns: invalid }, revision: 0 }, 400);
  await api(web + '/draft', owner, { draft, revision: 0 }, 200, 'PUT');
  assert.equal((await api(root + '/website')).returns, undefined);
  await api(web + '/publish', owner, { revision: 1 });
  assert.equal((await api(root + '/website')).returns.returns, 14);
  const { id, body } = await purchase();
  await api(web + '/publish', owner, { revision: 2, draft: { returns: { returns: 0 } } });
  assert.equal((await api(customer(id), buyer)).lines[0].canReturn, true);
  const final = await purchase();
  await api(customer(final.id), buyer, send(final.body), 409);
  await api(customer(final.id), buyer, send({ ...final.body, reason: 'damaged' }));
  await api(web + '/publish', owner, { revision: 3, draft });
  await api('/api/seller/products/' + p.id, owner, { returnRule: { mode: 'final', returns: 4 } }, 400, 'PUT');
  const form = new FormData();
  form.append('returnRule', JSON.stringify({ mode: 'exchanges', exchanges: 2 }));
  await api('/api/seller/products/' + p.id, owner, form, 200, 'PUT');
  const alt = await purchase();
  assert.equal(alt.details.lines[0].canReturn, false);
  assert.equal(alt.details.lines[0].canExchange, true);
  await Order.updateOne(
    { _id: alt.id },
    { $set: { 'shipping.deliveredAt': new Date(Date.now() - 6 * 86400000) } },
  );
  assert.equal((await api(customer(alt.id), buyer)).lines[0].canExchange, false);
  await api(customer(alt.id), buyer, send({ ...alt.body, reason: 'wrong' }));
  await api('/api/seller/products/' + p.id, owner, { returnRule: { mode: 'inherit' } }, 200, 'PUT');
  await api(customer(id), buyer, send({ ...body, storeId: store.id }), 400);
});
test('all tiers, partial decision, COD discount, concurrent receipt and idempotent settlement', async () => {
  for (const tier of ['free', 'basic', 'premium']) {
    await Store.updateOne({ _id: store.id }, { $set: { manualPlan: tier } });
    const { id, body } = await purchase();
    const result = await api(customer(id), buyer, send(body));
    await cmd(customer(id), buyer, result.cases[0], 'withdraw');
    assert.equal((await api(seller(id), owner)).lines[0].available, 1);
  }
  await api('/api/seller/premium/coupons', owner, {
    code: 'LINEN',
    value: 100,
    type: 'fixed',
    minimum: 0,
    maximum: 0,
    products: [p.id],
    categories: [],
    limit: 0,
    perCustomer: 0,
    active: true,
    first: false,
    start: new Date(Date.now() - 60000).toISOString(),
    end: new Date(Date.now() + 600000).toISOString(),
  });
  const { id, body } = await purchase(2, { coupon: 'LINEN' });
  const path = customer(id),
    admin = seller(id);
  let c = (await api(path, buyer, send({ ...body, quantity: 2 }))).cases[0];
  const decision = send({ ...approve, version: c.version, note: 'private staff memo' });
  const approveOnce = () => api(admin + '/' + c.id + '/approve', owner, decision);
  await Promise.all([approveOnce(), approveOnce()]);
  const updated = await api(path, buyer);
  assert.equal(updated.lines[0].available, 1);
  assert.ok(!JSON.stringify(updated).includes('private staff memo'));
  c = updated.cases[0];
  assert.deepEqual([c.value, c.fee, c.net], [45000, 5000, 40000]);
  await cmd(path, buyer, c, 'ship', { ...shipment, url: 'javascript:alert(1)' }, 400);
  c = (await cmd(path, buyer, c, 'ship', shipment)).cases[0];
  const before = await stock(0);
  const receive = send({ version: c.version, message: 'Inspected', restock: true });
  await Promise.all([1, 2].map(() => api(admin + '/' + c.id + '/receive', owner, receive)));
  assert.equal(await stock(0), before + 1);
  c = (await api(admin, owner)).cases[0];
  const pay = send({ version: c.version, collected: true, repaid: true, last4: 'ABCD', method: 'Cash' });
  await api(admin + '/' + c.id + '/refund', owner, { ...pay, collected: false }, 400);
  await Promise.all([1, 2].map(() => api(admin + '/' + c.id + '/refund', owner, pay)));
  const done = (await api(path, buyer)).cases[0];
  assert.equal(done.paid, 40000);
  assert.equal(done.history.filter((e) => e.action === 'refund').length, 1);
  const saved = await Order.findById(id);
  assert.equal(saved.totalAmount, 900);
  assert.equal(saved.status, 'delivered');
  assert.equal(saved.returnCases, undefined);
  const received = await api(inbox + '?filter=received', owner);
  assert.equal(received.received, 1);
  assert.equal(received.items[0].status, 'refunded');
});
test('request race and exchange reservation, release, unavailable alternative and separate shipment', async () => {
  const x = await purchase(),
    y = await purchase();
  const replacement = x.details.lines[0].options.find((o) => o.size === 'M').id;
  const create = (o) => api(customer(o.id), buyer, send({ ...o.body, remedy: 'exchange', replacement }), null);
  assert.deepEqual((await Promise.all([create(x), create(x)])).sort(), [200, 409]);
  assert.equal(await create(y), 200);
  const current = async (o) => (await api(seller(o.id), owner)).cases[0];
  const approveBoth = async (o) => cmd(seller(o.id), owner, await current(o), 'approve', approve, null);
  const results = await Promise.all([approveBoth(x), approveBoth(y)]);
  const [winner, loser] = results[0] === 200 ? [x, y] : [y, x];
  assert.deepEqual(results.sort(), [200, 409]);
  assert.equal(await stock(1), 0);
  let c = await current(loser);
  c = (await cmd(seller(loser.id), owner, c, 'offer', { message: 'Stock unavailable. Refund instead?' })).cases[0];
  assert.equal(c.remedy, 'exchange');
  c = (await cmd(customer(loser.id), buyer, c, 'accept')).cases[0];
  assert.equal(c.remedy, 'refund');
  await cmd(seller(loser.id), owner, c, 'reject', { message: 'Request cancelled by buyer.' });
  await cmd(seller(winner.id), owner, await current(winner), 'cancel', { message: 'Buyer wishes to resubmit.' });
  assert.equal(await stock(1), 1);
  const z = await purchase();
  await create(z);
  const a = seller(z.id);
  c = (await cmd(a, owner, await current(z), 'approve', approve)).cases[0];
  c = (await cmd(a, owner, c, 'receive', { message: 'Received', restock: false })).cases[0];
  c = (await cmd(a, owner, c, 'dispatch', shipment)).cases[0];
  c = (await cmd(a, owner, c, 'deliver')).cases[0];
  assert.equal(c.status, 'exchanged');
  assert.equal(await stock(1), 0);
  assert.equal(await create(z), 409);
});
test('phone-only guest proof rotation, ownership, private evidence and missing-item resolution', async () => {
  const secret = randomBytes(32).toString('hex');
  const { id, body, receipt } = await purchase(
    1,
    {
      viaWhatsApp: true,
      returnProof: hashKey(secret),
      delivery: { ...delivery, email: '', phone2: '9988776655' },
    },
    null,
  );
  const path = root + '/orders/' + id + '/returns';
  await api(path, 'Return ' + receipt.guestTrackingKey, undefined, 401, 'GET');
  const credentials = { secret, next: hashKey(randomBytes(32).toString('hex')) };
  const token = 'Return ' + (await api(path + '/access', null, credentials)).session;
  await api(path + '/access', null, credentials, 404);
  await api(path.replace('atelier', 'otherstore'), token, undefined, 404);
  await api(customer(id), buyer, undefined, 404);
  await api(seller(id), foreign, undefined, 404);
  await api(seller(id), null, undefined, 401);
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  function upload(bytes) {
    const form = new FormData();
    form.set('data', JSON.stringify(send({ ...body, reason: 'missing' })));
    form.set('photos', new Blob([bytes], { type: 'image/png' }), 'picture.png');
    return form;
  }
  await api(path, token, upload(Buffer.from('invalid')), 400);
  assert.equal(await ReturnPhoto.countDocuments(), 0);
  let c = (await api(path, token, upload(image))).cases[0];
  const url = '/' + c.id + '/photos/' + c.photos[0];
  assert.match((await api(path + url, token)).image, /^data:image\/webp/);
  await api(seller(id) + url, owner);
  await api(seller(id) + url, foreign, undefined, 404);
  await api(customer(id) + url, other, undefined, 404);
  assert.equal((await api(inbox, foreign)).items.length, 0);
  c = (await cmd(seller(id), owner, c, 'info', { message: 'Tell us more.' })).cases[0];
  c = (await cmd(path, token, c, 'reply', { message: 'Package arrived empty.' })).cases[0];
  c = (await cmd(seller(id), owner, c, 'approve', approve)).cases[0];
  assert.equal(c.status, 'refund');
  assert.equal(c.fee, 0);
  await Order.updateOne({ _id: id }, { $set: { 'returnAuth.until': new Date(0) } });
  await api(path, token, undefined, 404);
  await Order.updateOne({ _id: id }, { $set: { 'returnAuth.until': new Date(Date.now() + 60000) } });
  await api(path + '/revoke', token, {});
  await api(path, token, undefined, 404);
});
test('mixed basket, scoped coupon, base product exchange and unchanged variant identity after editing', async () => {
  const extra = await api(
    '/api/seller/products',
    owner,
    { name: 'Pin', category: 'Gifts', basePrice: 200, returnRule: { mode: 'final' } },
    201,
  );
  const product = await api('/api/seller/products/' + p.id, owner);
  const { variants } = await api(
    '/api/seller/products/' + p.id,
    owner,
    {
      variants: product.variants.map((v) => ({
        ...v,
        sizes: v.sizes.map((s) => ({ size: s.size, price: s.price, stock: s.stock })),
      })),
    },
    200,
    'PUT',
  );
  assert.equal(variants[0].sizes[0]._id, product.variants[0].sizes[0]._id);
  const items = [
    { productId: p.id, color: 'Blue', size: 'S', quantity: 1 },
    { productId: extra.id, quantity: 1 },
  ];
  const { id, details } = await purchase(1, { items, coupon: 'LINEN' });
  const pin = details.lines.find((l) => l.productId === extra.id);
  assert.equal(pin.value, 20000);
  assert.equal(details.lines.find((l) => l.productId === p.id).value, 40000);
  assert.equal(pin.canReturn, false);
  const path = customer(id);
  const body = send({ ...line, lineId: pin.lineId, reason: 'damaged', remedy: 'exchange', replacement: extra.id });
  const c = (await api(path, buyer, body)).cases[0];
  const approved = (await cmd(seller(id), owner, c, 'approve', { ...approve, returnless: true })).cases[0];
  assert.equal(approved.status, 'replacement');
  await cmd(seller(id), owner, approved, 'cancel', { message: 'Buyer cancelled.' });
  assert.equal((await api(path, buyer)).lines.find((l) => l.productId === extra.id).available, 1);
});
test('legacy manual assistance, missing dates, deleted products, indistinguishable foreign orders', async () => {
  const { id, body } = await purchase();
  await Order.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(id) },
    { $unset: { returnTerms: 1, 'shipping.deliveredAt': 1 } },
  );
  await Product.deleteOne({ _id: p.id, storeId: store.id });
  const d = await api(customer(id), buyer);
  assert.ok(d.lines[0].review);
  await api(customer(id), other, undefined, 404);
  await api(seller(id), owner, send(body), 400);
  const c = (await api(seller(id), owner, send({ ...body, verified: true, reason: 'damaged' }))).cases[0];
  assert.equal(c.fee, 0);
  await cmd(seller(id), owner, c, 'reject', { message: '' }, 400);
  await cmd(seller(id), owner, c, 'reject', { message: 'Please verify the purchase with us.' });
});
