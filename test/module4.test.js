// MODULE4_TEST_PORT=<disposable local mongod port> node --test test/module4.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import mongoose from 'mongoose';

Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID(),
  GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture' });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { Store, Order, Product, User } = mongoose.models;
let server, base, a, b, shirt, bag;
const delivery = { email: 'buyer@example.test', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001', name: 'Test buyer', phone: '9876543210', address: '12 Sample Street' };
const line = (quantity = 1) => ({ productId: shirt.id, color: 'Navy', size: 'L', quantity });
const payload = (items = [line()]) => ({ requestId: randomUUID(), delivery, items });
async function api(path, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) assert.equal(typeof data.error, 'string');
  return { status: res.status, data };
}
async function store(slug, isActive = true) {
  const owner = await User.create({ email: slug+'@example.test' });
  return { store: await Store.create({ ownerId: owner.id, name: slug, slug, isActive }), token: signToken(owner.id) };
}
before(async () => {
  const port = Number(process.env.MODULE4_TEST_PORT || process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:'+port+'/module4_'+randomUUID().replaceAll('-',''));
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  a = await store('first'); b = await store('second'); await store('inactive',false);
  shirt = await Product.create({ name:'Shirt',category:'tees',storeId:a.store.id,slot:1,basePrice:100,
    variants:[{color:'Navy',colorHex:'#123456',sizes:[{size:'S',price:95,stock:1},{size:'L',price:124.75,stock:3}]}] });
  bag = await Product.create({ name:'Bag',category:'bags',storeId:b.store.id,basePrice:50 });
  server = await new Promise(resolve => { const s = app.listen(0,'127.0.0.1',()=>resolve(s)); });
  base = 'http://127.0.0.1:'+server.address().port;
});
after(async () => {
  if (server) await new Promise(resolve=>server.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
test('catalog and detail project public fields and resolve the active store', async () => {
  const {data} = await api('/api/public/first');
  assert.deepEqual(data.products.map(p=>p.id),[shirt.id]);
  assert.deepEqual(Object.keys(data.store).sort(),['id','logo','name','slug']);
  assert.deepEqual(Object.keys(data.products[0]).sort(),['basePrice','category','description','id','images','name','variants']);
  assert.equal((await api('/api/public/first/products/'+shirt.id)).status,200);
  assert.equal((await api('/api/public/first/products/'+bag.id)).status,404);
  for (const slug of ['inactive','missing']) {
    const path='/api/public/'+slug;
    assert.equal((await api(path)).status,404);
    assert.equal((await api(path+'/products/'+shirt.id)).status,404);
    assert.equal((await api(path+'/orders',payload())).status,404);
  }
});
test('invalid or mixed carts never create a partial order', async () => {
  const beforeCount = await Order.countDocuments();
  for (const [items,status] of [
    [[],400], [[line(),{productId:bag.id,quantity:1}],404], [[line(2),line(2)],409],
    [[line(0)],400], [[line(1.5)],400], [[{...line(),color:'Red'}],400],
    [[{...line(),size:'XL'}],400], [[{...line(),color:''}],400],
  ]) assert.equal((await api('/api/public/first/orders',payload(items))).status,status);
  assert.equal((await api('/api/public/second/orders',payload([{productId:bag.id,size:'M',quantity:1}]))).status,400);
  assert.equal((await api('/api/public/first/orders',{...payload(),delivery:{...delivery,phone:'invalid'}})).status,400);
  assert.equal(await Order.countDocuments(),beforeCount);
});
test('COD ignores client prices and identity; concurrent retries return one confirmation', async () => {
  const users = await User.countDocuments();
  const request = { ...payload([{...line(),price:1,name:'Fake'},line()]), storeId:b.store.id, userId:b.store.ownerId, totalAmount:2,status:'paid' };
  const url='/api/public/first/orders';
  const pin={consent:true,latitude:13.09,longitude:80.28,accuracy:18};
  request.delivery={...delivery,deliveryPin:pin};
  for(const invalid of [{consent:false},{consent:undefined},{latitude:91},{longitude:-181},
    {latitude:"12"},{accuracy:201},{accuracy:0},{url:"https://example.test"}]){
    assert.equal((await api(url,{...request,delivery:{...delivery,deliveryPin:{...pin,...invalid}}})).status,400);
  }
  const replies=await Promise.all([api(url,request),api(url,request)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,201]);
  const receipt=replies[0].data;
  assert.deepEqual(receipt,replies[1].data);
  assert.deepEqual(Object.keys(receipt).sort(),['orderId','paymentMethod','totalAmount']);
  assert.equal(receipt.totalAmount,249.5);
  assert.equal(receipt.paymentMethod,'cod');
  assert.equal(await Order.countDocuments({storeId:a.store.id}),1);
  const mine=(await api('/api/seller/orders',undefined,a.token)).data;
  assert.equal(mine.length,1);
  const order=mine[0];
  assert.doesNotMatch(JSON.stringify(mine),/deliveryPin|latitude|longitude/);
  const detail=await api('/api/seller/orders/'+receipt.orderId,undefined,a.token);
  const {consentedAt,...savedPin}=detail.data.deliveryPin;
  assert.ok(Date.parse(consentedAt));
  assert.deepEqual(savedPin,pin);
  assert.equal((await api(url,{...request,delivery})).status,409);
  assert.equal((await api(url,{...request,delivery:{...delivery,deliveryPin:{...pin,latitude:13}}})).status,409);
  assert.equal(order.status,'pending'); assert.equal(order.userId,null); assert.equal(order.paymentMethod,'cod');
  assert.equal(order.items.length,1); assert.equal(order.items[0].name,'Shirt'); assert.equal(order.items[0].price,124.75);
  assert.equal(order.items[0].lineAmount,249.5); assert.equal(order.address.phone1,delivery.phone);
  assert.deepEqual((await api('/api/seller/orders',undefined,b.token)).data,[]);
  assert.equal((await api('/api/seller/orders/'+receipt.orderId,undefined,b.token)).status,404);
  assert.equal((await api(url,{...request,items:[line()]})).status,409);
  await Product.deleteOne({_id:shirt.id});
  assert.deepEqual((await api(url,request)).data,receipt);
  assert.equal((await api('/api/public/second/orders',{...request,items:[{productId:bag.id,quantity:1}]})).status,201);
  assert.equal(await User.countDocuments(),users);
});

test('checkout validates new guest fields, keeps old receipts replayable and binds signed-in orders to the JWT', async () => {
  const product = await Product.create({ name:'Shoe',category:'shoes',storeId:a.store.id,basePrice:500 });
  const items = [{ productId: product.id, quantity: 2 }];
  const url = '/api/public/first/orders';
  const buyer = await User.create({ email:'buyer@example.test' });
  const token = signToken(buyer.id);
  const original = { ...payload(items), userId:b.store.ownerId, storeId:b.store.id, paymentMethod:'razorpay', status:'paid' };
  const before = await Order.countDocuments();
  for (const change of [
    { email:undefined }, { email:'bad' }, { city:'   ' }, { state:4 }, { pincode:'123' }, { pincode:'000000' },
    { phone2:'invalid' }, { landmark:'x'.repeat(201) }, { deliveryInstructions:'x'.repeat(501) },
    { name:'<b>name</b>' }, { address:'' },
  ]) assert.equal((await api(url, { ...original, delivery:{ ...delivery, ...change } })).status,400);
  assert.equal((await api(url, original, 'invalid')).status,401);
  assert.equal(await Order.countDocuments(),before);
  const quote = (await api('/api/public/first/checkout/quote', {items})).data;
  assert.equal(quote.totalAmount, 1000);
  assert.equal(quote.items[0].lineAmount, 1000);
  assert.equal((await api('/api/public/second/checkout/quote', {items})).status,404);
  await Product.updateOne({_id:product.id}, {basePrice:501});
  assert.equal((await api(url, {...original, quoteId:quote.quoteId}, token)).status,409);
  assert.equal(await Order.countDocuments(),before);

  const guest = await api(url,original);
  assert.equal(guest.status,201);
  const savedGuest = await Order.findById(guest.data.orderId);
  assert.equal(savedGuest.userId, null);
  assert.equal(savedGuest.checkoutType, 'guest');
  assert.equal(savedGuest.customer.normalizedEmail, buyer.email);
  assert.equal((await api(url,original,token)).status,409);
  const next = (await api('/api/public/first/checkout/quote', {items})).data;
  const input = { ...original, requestId:randomUUID(), quoteId:next.quoteId, delivery: {
    ...delivery, email:'  Shipping@Example.test ', phone2:'9876543211', landmark:'Park', deliveryInstructions:'Ring bell',
  }};
  const responses = await Promise.all([api(url,input,token), api(url,input,token)]);
  assert.deepEqual(responses.map(r=>r.status).sort(), [200,201]);
  const receipt = responses[0].data;
  assert.equal(receipt.status,'pending');
  assert.equal(receipt.totalAmount,1002);
  assert.equal(receipt.items[0].lineAmount,1002);
  await Product.updateOne({_id:product.id}, {basePrice:550});
  const later = (await api('/api/public/first/checkout/quote', {items})).data;
  assert.equal(later.totalAmount,1100);
  assert.deepEqual((await api(url, {...input, quoteId:later.quoteId}, token)).data,receipt);
  assert.equal(receipt.paymentMethod,'cod');
  assert.doesNotMatch(JSON.stringify(receipt), /email|phone|address|userId|requestHash/i);
  const order = await Order.findById(receipt.orderId);
  assert.equal(order.userId.toString(),buyer.id);
  assert.equal(order.storeId.toString(),a.store.id);
  assert.equal(order.checkoutType,'authenticated');
  assert.equal(order.customer.normalizedEmail,'shipping@example.test');
  assert.equal(order.customer.email,'Shipping@Example.test');
  const sellerView = await api('/api/seller/orders/'+receipt.orderId, undefined, a.token);
  assert.equal(sellerView.status,200);
  assert.equal(sellerView.data.deliveryPin,undefined);
  assert.equal(sellerView.data.userId,buyer.id);
  assert.equal(sellerView.data.customer.email,'Shipping@Example.test');
  assert.doesNotMatch(JSON.stringify(sellerView.data), /buyer@example\.test/);
  assert.equal(order.address.state,delivery.state);
  assert.equal(order.address.phone2,'9876543211');
  assert.equal(order.address.deliveryInstructions,'Ring bell');
  assert.equal((await api(url,input,b.token)).status,409);
  assert.equal((await api(url,input)).status,409);
  for (const key of ['email','city','state','pincode','phone2','landmark','deliveryInstructions']) {
    const changed = { ...input.delivery, [key]: key === 'pincode' ? '600002' : key === 'phone2' ? '9876543212' : 'x'+input.delivery[key].trim() };
    assert.equal((await api(url,{ ...input,delivery:changed },token)).status,409, key);
  }
  await Product.deleteOne({_id:product.id});
  assert.deepEqual((await api(url,input,token)).data,receipt);
  assert.equal(await Order.countDocuments(),before+2);

  const legacy = {name:'Prior buyer',phone:'9876543210',address:'Old street'};
  const old = {requestId:randomUUID(),delivery:legacy,items};
  assert.equal((await api(url,old)).status,400);
  const hash = createHash('sha256').update(JSON.stringify([
    {name:legacy.name,phone1:legacy.phone,address:legacy.address},
    [{productId:product.id,color:'',size:'',quantity:2}],
  ])).digest('hex');
  const existing = await Order.create({storeId:a.store.id,checkoutRequestId:old.requestId,requestHash:hash,totalAmount:1000,paymentMethod:'cod'});
  const replay = await api(url,old);
  assert.equal(replay.status,200);
  assert.equal(replay.data.orderId,existing.id);
});
