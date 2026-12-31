import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID() });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { User, Store, Product, Order } = mongoose.models;
const account = '/api/public/alpha/account',
  other = '/api/public/bravo/account';
const address = {
  name: 'Alex',
  phone: '9988776655',
  city: 'Chennai',
  state: 'Tamil Nadu',
  address: 'House 5',
  pincode: '600001',
};
const saved = { ...address, label: 'Home', isDefault: true };
let server, base, a, b, first, second, product, orderId;
const password = randomUUID();
async function api(path, token, method = 'GET', data, expected = 200) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(data),
  });
  assert.equal(res.status, expected, path);
  return res.json();
}
async function person(name, password) {
  const user = await User.create({
    email: name + '@example.test',
    password,
    ...(!password && { googleId: randomUUID() }),
  });
  return { user, token: signToken(user.id) };
}
async function seller(slug) {
  const owner = await person(slug);
  return { ...owner, store: await Store.create({ name: slug, slug, ownerId: owner.user.id }) };
}
before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/customer_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  a = await seller('alpha');
  b = await seller('bravo');
  first = await person('first', password);
  second = await person('second');
  product = await Product.create({
    storeId: a.store.id,
    name: 'Blue shirt',
    basePrice: 350,
    category: 'tee',
  });
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('scoped profile and address book, default changes, no identity assignment', async () => {
  await api(account, null, 'GET', undefined, 401);
  await api(account + '/profile', first.token, 'PUT', { name: 'Alex', userId: second.user.id }, 400);
  await api(account + '/profile', first.token, 'PUT', { name: 'Alex', phone: address.phone });
  assert.equal((await api(account + '/profile', first.token)).name, 'Alex');
  assert.equal((await api(other + '/profile', first.token)).name, '');
  assert.equal((await api(account + '/profile', second.token)).hasPassword, false);
  const [row] = await api(account + '/addresses', first.token, 'POST', saved);
  const path = account + '/addresses/' + row.id;
  await api(path, second.token, 'PUT', saved, 404);
  await api(other + '/addresses/' + row.id, first.token, 'DELETE', undefined, 404);
  const rows = await api(account + '/addresses', first.token, 'POST', { ...saved, label: 'Work' });
  assert.deepEqual(
    rows.map((row) => row.isDefault),
    [false, true],
  );
  const edited = await api(path, first.token, 'PUT', { ...saved, address: 'New house' });
  assert.equal(edited[0].address, 'New house');
  assert.deepEqual(
    edited.map((row) => row.isDefault),
    [true, false],
  );
  assert.equal((await api(path, first.token, 'DELETE'))[0].isDefault, true);
});
test('order projection hides other buyers, stores, guest matches and payment IDs', async () => {
  const data = {
    items: [{ productId: product.id, quantity: 1 }],
    delivery: { ...address, email: first.user.email },
  };
  const route = '/api/public/alpha/orders';
  const guest = await api(route, null, 'POST', { ...data, requestId: randomUUID() }, 201);
  const receipt = await api(route, first.token, 'POST', { ...data, requestId: randomUUID() }, 201);
  orderId = receipt.orderId;
  const old = await Order.create({
    storeId: b.store.id,
    userId: first.user.id,
    totalAmount: 875,
    status: 'shipped',
    paymentId: 'private',
  });
  assert.equal((await api(account, first.token)).total, 1);
  assert.equal((await api(account, second.token)).total, 0);
  for (const suffix of ['', '/tracking']) {
    await api(account + '/orders/' + orderId + suffix, second.token, 'GET', undefined, 404);
    await api(account + '/orders/' + guest.orderId + suffix, first.token, 'GET', undefined, 404);
    await api(other + '/orders/' + orderId + suffix, first.token, 'GET', undefined, 404);
  }
  const historical = await api(other + '/orders/' + old.id + '/tracking', first.token);
  assert.deepEqual(historical.history, []);
  assert.doesNotMatch(JSON.stringify(historical), /private|paymentId|userId|storeId/);
  for (const q of ['Blue', orderId.slice(-8)]) {
    assert.equal((await api(account + '/orders?search=' + q, first.token)).orders[0].id, orderId);
  }
  assert.equal((await api(account + '/orders?status=delivered', first.token)).orders.length, 0);
  assert.equal((await api(account + '/orders/' + orderId, first.token)).address.address, address.address);
});
test('shipping and atomic history only accept seller-owned forward changes', async () => {
  const route = '/api/seller/orders/' + orderId;
  const tracking = () => api(account + '/orders/' + orderId + '/tracking', first.token);
  const shipment = {
    courierName: 'Courier',
    trackingNumber: '5678',
    trackingUrl: 'https://example.test/5678',
    estimatedDeliveryDate: '2027-01-01',
    customerNote: 'Leave at gate',
  };
  await api(route + '/shipping', b.token, 'PUT', shipment, 404);
  for (const trackingUrl of ['javascript:alert(1)', 'http://example.org', 'https://a:b@example.org']) {
    await api(route + '/shipping', a.token, 'PUT', { trackingUrl }, 400);
  }
  await api(route + '/shipping', a.token, 'PUT', { ...shipment, internalNote: 'no' }, 400);
  await api(route + '/shipping', a.token, 'PUT', shipment);
  const status = (status, expected = 200) => api(route + '/status', a.token, 'PUT', { status }, expected);
  await status('paid', 409);
  await status('processing');
  await status('processing');
  const updates = await Promise.all(
    [1, 2].map(() =>
      fetch(base + route + '/status', {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'shipped' }),
      }),
    ),
  );
  assert.ok(updates.every((r) => [200, 409].includes(r.status)));
  await status('processing', 409);
  await status('out_for_delivery');
  const current = await tracking();
  assert.equal(current.shipping.customerNote, shipment.customerNote);
  assert.deepEqual(
    current.history.map((e) => e.status),
    ['pending', 'processing', 'shipped', 'out_for_delivery'],
  );
  assert.ok(current.history.every((event) => event.changedAt && !event.changedBy));
  await status('delivered');
  await status('cancelled', 409);
  assert.equal((await tracking()).status, 'delivered');
  const legacy = await Order.create({
    storeId: a.store.id,
    userId: first.user.id,
    totalAmount: 49,
    status: 'paid',
  });
  await api('/api/seller/orders/' + legacy.id + '/status', a.token, 'PUT', { status: 'processing' });
  assert.equal((await api(account + '/orders/' + legacy.id, first.token)).paid, true);
  const another = await Order.create({ storeId: a.store.id, userId: first.user.id, totalAmount: 100 });
  await api('/api/seller/orders/' + another.id + '/status', a.token, 'PUT', { status: 'cancelled' });
  await api('/api/seller/orders/' + another.id + '/status', a.token, 'PUT', { status: 'shipped' }, 409);
  assert.equal((await api(account + '/orders?status=cancelled', first.token)).orders.length, 1);
});
test('password change checks the current password and preserves Google-only accounts', async () => {
  const path = account + '/password';
  const next = randomUUID();
  await api(path, second.token, 'PUT', { current: password, password: next }, 400);
  await api(path, first.token, 'PUT', { current: 'wrong', password: next }, 400);
  await api(path, first.token, 'PUT', { current: password, password: next });
  await api('/auth/login', null, 'POST', { email: first.user.email, password: next });
  await api('/auth/login', null, 'POST', { email: first.user.email, password }, 401);
});

test('WhatsApp checkout, private guest tracking and manual dispatch across plans', async () => {
  const root = '/api/public/alpha';
  const items = [{productId: product.id, quantity: 1}];
  const quote = await api(root + '/checkout/quote', null, 'POST', {items});
  const delivery = {...address, phone2: '9876543210'};
  const body = {items, delivery, viaWhatsApp: true, quoteId: quote.quoteId, requestId: randomUUID()};
  const create = (data, code) => api(root + '/orders', null, 'POST', data, code);
  await create(body, 403);
  await Store.updateOne({_id:a.store.id}, {whatsapp:'9876543210'});
  await create({...body, delivery:address}, 400);
  await create({...body, delivery:{...delivery,email:'invalid'}}, 400);
  await create({...body, viaWhatsApp:false}, 400);
  const receipt = await create(body, 201);
  assert.equal(receipt.whatsappNumber,'919876543210');
  assert.equal(receipt.totalAmount, quote.totalAmount);
  assert.match(receipt.guestTrackingKey,/^[a-f0-9]{48}$/);
  const repeat = await create(body, 200);
  assert.equal(repeat.orderId, receipt.orderId);
  assert.equal(repeat.guestTrackingKey, receipt.guestTrackingKey);
  const seller = '/api/seller/orders/'+receipt.orderId;
  const record = () => api(seller,a.token);
  const saved = await record();
  assert.equal(saved.viaWhatsApp,true);
  assert.equal(saved.address.phone2,delivery.phone2);
  assert.equal(saved.customer.email,undefined);
  assert.equal(saved.guestTrackingKey,undefined);
  const path = '/orders/'+receipt.orderId+'/tracking';
  const access = { key:receipt.guestTrackingKey };
  const track = () => api(root+path,null,'POST',access);
  await api(root+path,null,'POST',{},404);
  await api(root+path,null,'POST',{key:'f'.repeat(48)},404);
  await api('/api/public/bravo'+path,null,'POST',access,404);
  assert.equal((await track()).status,'pending');
  const fields = { courierName:'India Post', trackingNumber:'AB123456789IN' };
  await api(seller+'/ship',b.token,'PUT',fields,404);
  await api(seller+'/ship',a.token,'PUT',{...fields,trackingNumber:' '},400);
  await api(seller+'/ship',a.token,'PUT',{...fields,status:'delivered'},400);
  assert.equal((await record()).status,'pending');
  const response = await Promise.all([1,2].map(()=>fetch(base+seller+'/ship',{method:'PUT',
    headers:{'Content-Type':'application/json', Authorization:'Bearer '+a.token},body:JSON.stringify(fields)})));
  assert.deepEqual(response.map(r=>r.status).sort(),[200,409]);
  const info = await track();
  assert.equal(info.status,'shipped');
  assert.equal(info.shipping.trackingNumber,fields.trackingNumber);
  assert.ok(info.shipping.shippedAt);
  assert.deepEqual(info.history.map(h=>h.status),['pending','shipped']);
  assert.doesNotMatch(JSON.stringify(info),/phone|address|customer|email|userId|items|changedBy|guestTrackingKey|deliveryPin/);
  await api(seller+'/status',a.token,'PUT',{status:'delivered'});
  assert.ok((await track()).shipping.deliveredAt);
  await api(seller+'/ship',a.token,'PUT',{...fields,trackingNumber:'replacement'},409);
  assert.equal((await track()).shipping.trackingNumber,fields.trackingNumber);
});

test('saving a guest receipt adds tracking only, scoped to the signed-in account and store', async () => {
  const guest = await person('bookmarks', randomUUID());
  const prefix = '/api/public/alpha';
  const items = [{productId: product.id, quantity: 1}];
  const {quoteId} = await api(prefix + '/checkout/quote', null, 'POST', {items});
  const receipt = await api(prefix + '/orders', null, 'POST', {
    items, quoteId, requestId: randomUUID(), delivery:{...address, email: guest.user.email},
  }, 201);
  const path = '/orders/' + receipt.orderId;
  const tracking = path + '/tracking';
  const proof = {key:receipt.guestTrackingKey};
  assert.ok(proof.key);
  await api(account + tracking, null, 'PUT', proof, 401);
  await api(account + tracking, guest.token, 'GET', undefined, 404);
  await api(account + tracking, guest.token, 'PUT', {...proof,userId:second.user.id}, 400);
  await api(account + tracking, guest.token, 'PUT', {key:'f'.repeat(48)}, 404);
  await api(other + tracking, guest.token, 'PUT', proof, 404);
  for(let i=0;i<2;i++) await api(account + tracking, guest.token, 'PUT', proof);
  const home = await api(account, guest.token);
  assert.equal(home.total, 1);
  assert.equal(home.recent[0].trackingOnly, true);
  const list = await api(account + '/orders', guest.token);
  assert.equal(list.orders.length, 1);
  assert.equal(list.orders[0].id, receipt.orderId);
  assert.equal((await api(account + '/orders?search=Blue', guest.token)).orders.length, 0);
  assert.equal((await api(account + '/orders?search=' + receipt.orderId, guest.token)).orders.length, 1);
  const saved = await api(account + tracking, guest.token);
  assert.equal(saved.trackingOnly, true);
  assert.equal(saved.status,'pending');
  assert.doesNotMatch(JSON.stringify([list,saved,home]),/customer|items|address|userId|storeId|TrackingKey|payment|totalAmount|returnAuth/);
  await api(account + tracking, second.token, 'GET', undefined, 404);
  await api(other + tracking, guest.token, 'GET', undefined, 404);
  await api(account + path, guest.token, 'GET', undefined, 404);
  await api(prefix + tracking,null,'POST',proof);
  assert.equal((await Order.findById(receipt.orderId)).userId,null);
});
