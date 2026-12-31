import { before, after, test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import sharp from 'sharp';

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null',
  JWT_SECRET: randomUUID(),
  NODE_ENV: 'development',
  DEV_PLAN_SWITCHING: 'true',
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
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
const guest = randomBytes(32).toString('hex'),
  stranger = randomBytes(32).toString('hex');
const preset = '/api/seller/personalization/presets',
  products = '/api/seller/products';
const config = {
  mode: 'required',
  title: 'Personalize',
  fields: [
    { type: 'text', id: 'name', label: 'Back name', fee: 5000, required: true },
    { type: 'photo', id: 'print', label: 'Front image', required: true, fee: 10000 },
    { type: 'number', id: 'jersey', label: 'Jersey number', max: 999 },
  ],
};
let base, server, owner, foreign, buyer, other, store, p;
async function api(path, auth, data, expected = 200, method = data ? 'POST' : 'GET') {
  const file = data instanceof FormData;
  const r = await fetch(base + path, {
    method,
    headers: {
      ...(file ? {} : { 'Content-Type': 'application/json' }),
      ...(auth && (auth.startsWith('Bearer') ? { Authorization: auth } : { 'X-Design-Key': auth })),
    },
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
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/designs_' + randomUUID().replaceAll('-', ''));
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
  await setPlan('premium');
  p = await product(config);
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
const setPlan = async (plan) => api('/api/billing/development-plan', owner, { plan });
const product = (personalization, stock = 40, expected = 201) =>
  api(
    products,
    owner,
    {
      name: 'Shirt',
      category: 'Shirts',
      basePrice: 499,
      personalization,
      variants: [{ color: 'Blue', colorHex: '#333333', sizes: [{ size: 'S', price: 499, stock }] }],
    },
    expected,
  );
const designs = (p) => root + '/products/' + p.id + '/designs';
const begin = (p, user = buyer) => api(designs(p), user, { version: p.personalization.version }, 201);
const picture = (asset) => ({ asset, x: 0.5, y: 0.5, zoom: 1, rotation: 0, fit: 'cover', caption: '' });
const save = (p, d, answers, user = buyer, status = 200, extras = {}) =>
  api(
    designs(p) + '/' + d.id + '/save',
    user,
    { revision: d.revision, variantPrice: 499, color: 'Blue', size: 'S', answers, confirmed: true, ...extras },
    status,
  );
const line = (p, d, quantity = 1) => ({
  productId: p.id,
  quantity,
  color: 'Blue',
  size: 'S',
  ...(d && { designId: d.id, designRevision: d.revision }),
});
const quote = (items, user = buyer, status = 200, coupon) =>
  api(root + '/checkout/quote', user, { items, coupon }, status);
const stock = async (p) => (await Product.findById(p.id)).variants[0].sizes[0].stock;
async function photo(p, d, user = buyer, buffer, status = 200) {
  const form = new FormData();
  form.append(
    'image',
    new Blob(
      [
        buffer ||
          (await sharp({ create: { width: 620, height: 400, channels: 3, background: '#b96653' } })
            .png()
            .toBuffer()),
      ],
      { type: 'image/png' },
    ),
    'test.png',
  );
  form.append('revision', d.revision);
  const data = await api(designs(p) + '/' + d.id + '/assets', user, form, status);
  if (data.revision) d.revision = data.revision;
  return picture(data.asset);
}
test('guest T-shirts, two private files, distinct lines, replay, scoped jobs, downgrade and cancellation', async () => {
  const d = await begin(p, guest),
    path = designs(p) + '/' + d.id;
  await api(path, stranger, undefined, 404);
  await api(path, other, undefined, 404);
  await photo(p, d, guest, Buffer.from('invalid'), 400);
  const pic = await photo(p, d, guest);
  await api(path + '/assets/' + pic.asset, stranger, undefined, 404);
  await api(path + '/assets/' + pic.asset + '/remove', stranger, { revision: d.revision }, 404);
  const answers = { name: 'Asha', jersey: '07', print: [pic] };
  await save(p, d, answers, guest, 400, { confirmed: false });
  await save(p, d, answers, guest, 409, { variantPrice: 1 });
  const first = await save(p, d, answers, guest);
  assert.equal(first.total, 64900);
  await save(p, d, answers, guest, 409);
  const clone = await api(path + '/duplicate', guest, { revision: first.revision }, 201);
  const otherPhoto = clone.answers.print[0];
  assert.notEqual(otherPhoto.asset, pic.asset);
  const removed = await api(designs(p) + '/' + clone.id + '/assets/' + otherPhoto.asset + '/remove', guest, {
    revision: clone.revision,
  });
  clone.revision = removed.revision;
  const replacement = await photo(p, clone, guest);
  const second = await save(p, clone, { name: 'தமிழ்', print: [replacement] }, guest);
  assert.equal((await api(path + '/assets/' + pic.asset, guest)).width, 620);
  const items = [line(p, first, 2), line(p, second)];
  await quote([line(p)], guest, 409);
  await quote(items, stranger, 404);
  await quote([line(p, first, 40), line(p, second)], guest, 409);
  const { quoteId } = await quote(items, guest);
  const input = { items, delivery, requestId: randomUUID(), quoteId };
  const receipt = await api(root + '/orders', guest, input, 201);
  const id = receipt.orderId;
  assert.equal(receipt.totalAmount, 1947);
  assert.equal(await stock(p), 37);
  assert.equal((await api(root + '/orders', guest, input, 200)).orderId, id);
  const order = await api('/api/seller/orders/' + id, owner);
  assert.doesNotMatch(JSON.stringify(order), /Asha|data:image/);
  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].price, 649);
  const job = '/api/seller/orders/' + id + '/items/' + order.items[0]._id + '/design';
  await api(job, foreign, undefined, 404);
  await api(job + '/assets/' + replacement.asset, owner, undefined, 404);
  await api(path, guest, undefined, 404);
  await setPlan('basic');
  try {
    assert.equal((await api(job, owner)).answers.jersey, '07');
    assert.equal((await api(job + '/stage', owner, { stage: 'producing' })).stage, 'producing');
    assert.equal((await api(job + '/stage', owner, { stage: 'ready' })).stage, 'ready');
    assert.match((await api(job + '/assets/' + pic.asset + '?download=1', owner)).image, /^data:image\/png/);
    await api('/api/seller/orders/' + id + '/status', owner, { status: 'cancelled' }, 200, 'PUT');
    assert.equal(await stock(p), 40);
  } finally {
    await setPlan('premium');
  }
});
test('conditional gift pricing and ordinary mixed cart, missing, hidden and forged answers', async () => {
  const gift = await product({
    mode: 'optional',
    title: 'Gift',
    fields: [
      { id: 'wrap', type: 'checkbox', label: 'Wrap', fee: 1500 },
      {
        id: 'msg',
        type: 'message',
        label: 'Message',
        required: true,
        fee: 1000,
        when: { field: 'wrap', values: ['yes'] },
      },
    ],
  });
  const d = await begin(gift);
  for (const a of [{ msg: 'hidden' }, { wrap: 'yes' }, { wrap: 'no' }, { price: '1' }])
    await save(gift, d, a, buyer, 400);
  const off = await save(gift, d, {});
  assert.equal(off.total, 49900);
  const saved = await save(gift, off, { wrap: 'yes', msg: 'Private greeting' });
  assert.equal(saved.total, 52400);
  const items = [line(gift, saved), line(gift)];
  await quote(items, other, 404);
  await quote([line(gift, off)], buyer, 409);
  const { quoteId } = await quote(items);
  const { orderId: id } = await api(
    root + '/orders',
    buyer,
    { items, delivery, requestId: randomUUID(), quoteId },
    201,
  );
  const order = await Order.findById(id);
  const route = root + '/account/orders/' + id + '/items/' + order.items[0].id + '/design';
  assert.equal((await api(route, buyer)).answers.msg, 'Private greeting');
  await api(route, other, undefined, 404);
  await api(route, guest, undefined, 401);
  assert.equal(order.totalAmount, 1023);
});
test('Free and Basic direct guards, paused required products and safe website draft', async () => {
  const { version } = p.personalization;
  for (const plan of ['free', 'basic']) {
    await setPlan(plan);
    try {
      await product(config, 1, 403);
      await api(preset, owner, { name: 'Shirt', config }, 403);
      await api(designs(p), owner, { version }, 403);
      const paused = await api(root + '/products/' + p.id, buyer);
      assert.deepEqual(paused.personalization, { mode: 'paused' });
      const plain = await product(undefined);
      await quote([line(plain)]);
    } finally {
      await setPlan('premium');
    }
  }
  const saved = await api(preset, owner, { name: 'Shirt', config });
  assert.equal(saved.config.title, 'Personalize');
  await api(preset + '/' + saved._id, owner, undefined, 200, 'DELETE');
  await api(
    web + '/draft',
    owner,
    { revision: 0, draft: { customShop: { enabled: true, title: 'Your story', productIds: [p.id] } } },
    200,
    'PUT',
  );
  assert.equal((await api(root + '/website')).customShop, undefined);
  await api(web + '/publish', owner, { revision: 1 });
  assert.equal((await api(root + '/website')).customShop.title, 'Your story');
});
test('album order, captions, minimum resolution, expired draft and cleanup', async () => {
  const a = await product({
    mode: 'required',
    title: 'Album',
    fields: [
      {
        id: 'photos',
        type: 'gallery',
        label: 'Pages',
        captions: true,
        required: true,
        minPixels: 180,
        min: 2,
        max: 4,
        included: 1,
        extra: 2500,
      },
    ],
  });
  const d = await begin(a),
    one = await photo(a, d),
    two = await photo(a, d);
  await save(a, d, { photos: [one] }, buyer, 400);
  await save(a, d, { photos: [one, { ...two, zoom: 4 }] }, buyer, 400);
  const ready = await save(a, d, { photos: [{ ...two, caption: 'Second' }, one] });
  assert.equal(ready.total, 52400);
  assert.equal(ready.answers.photos[0].asset, two.asset);
  const { Design, Artwork } = await import('../models/Personalization.js');
  await Design.updateOne({ _id: d.id }, { $set: { expires: new Date(0) } });
  await api(designs(a) + '/' + d.id, buyer, undefined, 410);
  await (await import('../services/designs.js')).cleanDesigns();
  assert.equal(await Artwork.countDocuments({ designId: d.id }), 0);
});

const textConfig = {
  mode: 'required',
  title: 'Print',
  fields: [{ type: 'text', id: 'name', label: 'Name', required: true, fee: 5000 }],
};
test('simulated payment reserves once, respects coupon, completes original print snapshot after downgrade', async () => {
  const shirt = await product(textConfig, 4);
  const saved = await save(shirt, await begin(shirt), { name: 'Original' });
  const items = [line(shirt, saved, 2)];
  const coupon = 'PRINT';
  await api('/api/seller/premium/payments', owner, { online: true }, 200, 'PUT');
  await api('/api/seller/premium/coupons', owner, {
    code: coupon,
    type: 'fixed',
    value: 10,
    minimum: 0,
    maximum: 0,
    products: [],
    categories: [],
    perCustomer: 0,
    first: false,
    limit: 1,
    active: true,
    start: new Date(0).toISOString(),
    end: new Date(Date.now() + 3600000).toISOString(),
  });
  const { quoteId } = await quote(items, buyer, 200, coupon),
    requestId = randomUUID();
  const init = await api(root + '/premium/payments', buyer, { requestId, items, delivery, quoteId, coupon });
  assert.equal(await stock(shirt), 2);
  assert.equal((await api(designs(shirt) + '/' + saved.id, buyer)).state, 'held');
  await save(shirt, saved, { name: 'Changed' }, buyer, 409);
  await Product.updateOne(
    { _id: shirt.id },
    { $set: { 'personalization.title': 'Edited', 'personalization.version': randomUUID() } },
  );
  await setPlan('free');
  try {
    const complete = () =>
      api(root + '/confirm-payment/' + init.intent, buyer, { requestId, outcome: 'successful' });
    const receipt = await complete();
    assert.equal(receipt.totalAmount, 1088);
    assert.equal((await complete()).orderId, receipt.orderId);
    assert.equal(await stock(shirt), 2);
    const order = await Order.findById(receipt.orderId);
    assert.equal(
      (await api('/api/seller/orders/' + order.id + '/items/' + order.items[0].id + '/design', owner)).config
        .title,
      'Print',
    );
  } finally {
    await setPlan('premium');
  }
});
test('only one printed buyer can win the last physical unit', async () => {
  const product1 = await product(textConfig, 1);
  const attempts = await Promise.all(
    [buyer, other].map(async (user) => {
      const d = await save(product1, await begin(product1, user), { name: 'Test' }, user);
      const items = [line(product1, d)],
        { quoteId } = await quote(items, user);
      return () => api(root + '/orders', user, { items, delivery, quoteId, requestId: randomUUID() }, null);
    }),
  );
  assert.deepEqual((await Promise.all(attempts.map((f) => f()))).sort(), [201, 409]);
  assert.equal(await stock(product1), 0);
});
test('mapped guest origin, oversized and lost proof, signed-in claim, grants and manual override', async () => {
  const gift = await product(textConfig);
  const url = designs(gift);
  await mongoose.models.StoreDomain.create({
    host: 'atelier.test',
    verified: new Date(),
    simulation: true,
    storeId: store.id,
  });
  const response = await fetch(base + url, {
    method: 'POST',
    headers: { Origin: 'https://atelier.test', 'Content-Type': 'application/json', 'X-Design-Key': guest },
    body: JSON.stringify({ version: gift.personalization.version }),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://atelier.test');
  const path = url + '/' + (await response.json()).id;
  const preflight = await fetch(base + path + '/assets', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://atelier.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-design-key',
    },
  });
  assert.match(preflight.headers.get('access-control-allow-headers'), /x-design-key/i);
  await api(path, null, undefined, 401);
  await api(path, stranger, undefined, 404);
  const claim = await fetch(base + path, { headers: { Authorization: buyer, 'X-Design-Key': guest } });
  assert.equal(claim.status, 200);
  await api(path, guest, undefined, 404);
  const d = await api(path, buyer);
  await photo(gift, d, buyer, Buffer.alloc(5242881), 400);
  await api(path + '/discard', other, { revision: 0 }, 404);
  await api(path + '/discard', buyer, { revision: 0 });
  await api(path, buyer, undefined, 404);
  process.env.DEV_PLAN_SWITCHING = 'false';
  try {
    await Store.updateOne(
      { _id: store.id },
      { $set: { grantPlan: 'premium', grantUntil: new Date(Date.now() + 60000) } },
    );
    await begin(gift);
    await Store.updateOne({ _id: store.id }, { $set: { manualPlan: 'basic' } });
    await api(url, buyer, { version: gift.personalization.version }, 403);
  } finally {
    await Store.updateOne({ _id: store.id }, { $unset: { manualPlan: 1, grantPlan: 1, grantUntil: 1 } });
    process.env.DEV_PLAN_SWITCHING = 'true';
  }
});
test('failed payment frees a reservation, retry succeeds and draft cleanup leaves order artwork intact', async () => {
  await api('/api/seller/premium/payments', owner, { online: true }, 200, 'PUT');
  const shirt = await product(config, 1);
  const d = await begin(shirt),
    pic = await photo(shirt, d);
  const saved = await save(shirt, d, { name: 'Private name', print: [pic] });
  const items = [line(shirt, saved)];
  const { Design, Artwork } = await import('../models/Personalization.js');
  for (const outcome of ['failed', 'successful']) {
    const { quoteId } = await quote(items),
      requestId = randomUUID();
    const init = await api(root + '/premium/payments', buyer, { requestId, items, delivery, quoteId });
    assert.equal(await stock(shirt), 0);
    await api(root + '/confirm-payment/' + init.intent, buyer, { requestId, outcome });
    assert.equal(await stock(shirt), outcome === 'failed' ? 1 : 0);
  }
  await Design.updateOne({ _id: d.id }, { $set: { expires: new Date(0) } });
  await (await import('../services/designs.js')).cleanDesigns();
  assert.equal(await Artwork.countDocuments({ designId: d.id }), 1);
});
test('partial COD refund uses personalized purchase value after downgrade and seller edits', async () => {
  const { revision } = await api(web, owner);
  await api(web + '/publish', owner, {
    revision,
    draft: {
      policies: { returnPolicy: { enabled: true, heading: 'Returns', content: 'Return within 14 days.' } },
      returns: { configured: true, returns: 14, exchanges: 7 },
    },
  });
  const shirt = await product(textConfig);
  const design = await save(shirt, await begin(shirt), { name: 'Print this' });
  const items = [line(shirt, design, 2)],
    { quoteId } = await quote(items);
  const receipt = await api(root + '/orders', buyer, { items, quoteId, delivery, requestId: randomUUID() }, 201);
  const id = receipt.orderId;
  const { version } = shirt.personalization;
  await setPlan('basic');
  try {
    await api(products + '/' + shirt.id, owner, { description: 'Changed' }, 200, 'PUT');
    await api(products + '/' + shirt.id, owner, { personalization: { mode: 'off', version } }, 200, 'PUT');
    await api('/api/seller/orders/' + id + '/status', owner, { status: 'delivered' }, 200, 'PUT');
    const path = root + '/account/orders/' + id + '/returns',
      admin = inbox + '/orders/' + id;
    const { lines } = await api(path, buyer);
    const send = (o) => ({ ...o, requestId: randomUUID() });
    let c = (
      await api(
        path,
        buyer,
        send({ quantity: 1, reason: 'mind', message: 'Return one', remedy: 'refund', lineId: lines[0].lineId }),
      )
    ).cases[0];
    const action = async (key, data) =>
      (c = (await api(admin + '/' + c.id + '/' + key, owner, send({ ...data, version: c.version }))).cases[0]);
    await action('approve', { quantity: 1, returnless: false, message: 'Return one item' });
    assert.equal(c.value, 54900);
    c = (
      await api(
        path + '/' + c.id + '/ship',
        buyer,
        send({ version: c.version, courier: 'Parcel', number: 'A1234', url: 'https://example.test/parcel' }),
      )
    ).cases[0];
    await action('receive', { message: 'Inspected', restock: false });
    await action('refund', { collected: true, repaid: true, last4: 'ABCD', method: 'Cash' });
    assert.equal(c.paid, 54900);
    assert.equal((await Order.findById(id)).totalAmount, 1098);
  } finally {
    await setPlan('premium');
  }
});
test('cart edit invalidates the original only after validation and rejects stale edits and quotes', async () => {
  const item = await product(textConfig);
  const original = await save(item, await begin(item), { name: 'Old' });
  const items = [line(item, original)];
  const { quoteId } = await quote(items);
  const edit = () =>
    api(designs(item) + '/' + original.id + '/duplicate', buyer, { revision: original.revision, edit: true }, 201);
  const first = await edit(),
    stale = await edit();
  await save(item, first, {}, buyer, 400);
  assert.equal((await quote(items)).quoteId, quoteId);
  const current = await save(item, first, { name: 'New' });
  assert.ok(current.revision > original.revision);
  await save(item, stale, { name: 'Lost edit' }, buyer, 409);
  await quote(items, buyer, 410);
  const currentItems = [line(item, current)];
  await api(root + '/orders', buyer, { items: currentItems, delivery, quoteId, requestId: randomUUID() }, 409);
  assert.equal(await stock(item), 40);
});
