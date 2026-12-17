// Start a disposable local mongod, then run MODULE3_TEST_PORT=<port> node --test test/module3.test.js.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import mongoose from 'mongoose';

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID(), GOOGLE_OAUTH_CLIENT_ID: 'test',
  CLOUDINARY_CLOUD_NAME: 'fixture', CLOUDINARY_API_KEY: 'fixture', CLOUDINARY_SECRET: 'fixture',
  GOOGLE_OAUTH_CLIENT_SECRET: 'test', RAZOR_TEST_API_KEY: 'rzp_test_fixture', RAZOR_KEY_SECRET: randomUUID(),
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { default: cloudinary } = await import('../config/cloudinary.js');
const { getRazorpay } = await import('../routes/checkout.js');
const { User, Store, Product, Order, Subscription } = mongoose.models;
let listener, url;
const assets = new Set();
const fields = { name: 'Shirt', category: 'tees', basePrice: 70 };
const seller = '/api/seller';
let a, b, buyer, pa, pb, oa, ob;

async function account(name, role = 'user') {
  const user = await User.create({ email: name + '@example.test', role });
  return { user, token: signToken(user._id) };
}

async function call(method, path, who, data, status = 200) {
  const headers = who ? { Authorization: 'Bearer ' + who.token } : {};
  let body = data;
  if (data && !(data instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(data);
  }
  const response = await fetch(url + path, { method, headers, body });
  const result = await response.json();
  assert.equal(response.status, status, method + ' ' + path + ': ' + (result.error || response.status));
  if (status >= 400) assert.equal(typeof result.error, 'string');
  return result;
}
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWPQDmnUDmlkgFAAGrYEASSJDc8AAAAASUVORK5CYII=', 'base64');
function multipart(values, upload = true) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.append(key, String(value));
  if (upload) form.append('images', new Blob([photo], { type: 'image/png' }), 'fixture.png');
  return form;
}

before(async () => {
  const port = Number(process.env.MODULE3_TEST_PORT || process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Supply a disposable local MongoDB port');
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/module3_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  cloudinary.uploader.upload_stream = (options, callback) => new Writable({
    write(chunk, encoding, done) { done(); },
    final(done) {
      const id = options.folder + '/' + randomUUID();
      assets.add(id);
      callback(null, { public_id: id, secure_url: 'https://example.test/' + id });
      done();
    },
  });
  cloudinary.uploader.destroy = async id => { assert.ok(assets.delete(id)); };
  getRazorpay().orders.create = async options => ({ ...options, id: 'order_' + randomUUID() });
  listener = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  url = 'http://127.0.0.1:' + listener.address().port;
  a = await account('legacy', 'admin'); b = await account('second'); buyer = await account('buyer');
  for (const [owner, slug, legacy] of [[a,'first',true],[b,'second',false]]) {
    owner.store = await Store.create({ ownerId: owner.user._id, name: slug, slug, legacy });
  }
  pa = await call('POST', '/products', a, multipart(fields), 201);
  pb = await call('POST', seller+'/products', b, multipart({...fields, category:'private'}), 201);
  oa = await Order.create({ storeId:a.store._id, userId:buyer.user._id, totalAmount:11 });
  ob = await Order.create({ storeId:b.store._id, userId:b.user._id, totalAmount:12 });
});
after(async () => {
  if (listener) await new Promise(resolve => listener.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('seller catalog and orders are isolated in both directions; foreign edits do not touch assets', async () => {
  for (const [owner, mine, other, ownOrder, foreignOrder] of [[a,pa,pb,oa,ob],[b,pb,pa,ob,oa]]) {
    assert.deepEqual((await call('GET',seller+'/products',owner)).map(p=>p.id),[mine.id]);
    assert.equal((await call('GET',seller+'/products/'+mine.id,owner)).name,fields.name);
    const path = seller+'/products/'+other.id;
    const before = [...assets];
    await call('GET',path,owner,null,404);
    await call('PUT',path,owner,multipart({name:'Changed'}),404);
    await call('DELETE',path,owner,null,404);
    assert.deepEqual([...assets],before);
    const unchanged = await Product.findById(other.id);
    assert.equal(unchanged.name,fields.name);
    assert.deepEqual([...unchanged.images],other.images);
    assert.deepEqual((await call('GET',seller+'/orders',owner)).map(o=>o.id),[ownOrder.id]);
    assert.equal((await call('GET',seller+'/orders/'+ownOrder.id,owner)).id,ownOrder.id);
    await call('GET',seller+'/orders/'+foreignOrder.id,owner,null,404);
    await call('PUT',seller+'/orders/'+foreignOrder.id+'/status',owner,{status:'shipped'},404);
    assert.equal((await Order.findById(foreignOrder.id)).status,foreignOrder.status);
  }
  await call('DELETE',seller+'/orders/'+ob.id,b,null,404);
  await call('GET',seller+'/orders?storeId='+a.store.id,b,null,400);
  await call('GET',seller+'/products',null,null,401);
  await call('GET',seller+'/orders',buyer,null,404);
  await call('POST',seller+'/products',b,{...fields,storeId:a.store.id},400);
  await call('PUT',seller+'/products/'+pb.id,b,{ownerId:a.user.id},400);
  await call('PUT',seller+'/orders/'+ob.id+'/status',b,{status:'shipped',storeId:a.store.id},400);
  await call('PUT',seller+'/orders/'+ob.id+'/status',b,{status:'unknown'},400);
  assert.equal((await call('PUT',seller+'/orders/'+ob.id+'/status',b,{status:'shipped'})).status,'shipped');
});

test('missing photo configuration permits photo-free saves and preserves stored products and images on rejection', async () => {
  const path = seller + '/products';
  const original = await Product.findById(pb.id).select('+managedImages').lean();
  const priorAssets = new Set(assets);
  const originalCount = await Product.countDocuments();
  const variants = JSON.stringify([{ color: 'Blue', colorHex: '#0000ff', sizes: [{ size: 'M', stock: 4, price: 135 }] }]);
  for (const key of ['cloud_name', 'api_key', 'api_secret']) {
    const previous = cloudinary.config()[key];
    cloudinary.config({ [key]: '' });
    try {
      const plain = await call('POST', path, b, multipart({ ...fields, variants }, false), 201);
      assert.deepEqual(plain.images, []);
      await call('DELETE', path + '/' + plain.id, b);

      const rejected = await call('POST', path, b, multipart({ ...fields, variants }), 503);
      assert.match(rejected.error, /Photo uploads are unavailable/);
      const edit = multipart({ name: 'Unsaved edit', existingImages: '[]', variants }, false);
      edit.append('variantImages_0', new Blob([photo], { type: 'image/png' }), 'variant.png');
      await call('PUT', path + '/' + pb.id, b, edit, 503);
      assert.equal(await Product.countDocuments(), originalCount);
      assert.deepEqual(await Product.findById(pb.id).select('+managedImages').lean(), original);
      assert.deepEqual(assets, priorAssets);
    } finally {
      cloudinary.config({ [key]: previous });
    }
  }
});

test('provider errors redact details and roll back partial main and variant uploads on create and edit', async () => {
  const path = seller + '/products';
  const stored = await Product.findById(pb.id).select('+managedImages').lean();
  const count = await Product.countDocuments();
  const originalAssets = new Set(assets);
  const stream = cloudinary.uploader.upload_stream;
  const variants = JSON.stringify([{color:'Blue',colorHex:'#0000ff',sizes:[{size:'M',stock:1,price:30}]}]);
  try {
    for (const method of ['POST','PUT']) {
      let attempts = 0;
      cloudinary.uploader.upload_stream = (options, callback) => {
        if (++attempts === 1) return stream(options,callback);
        return new Writable({write(chunk, encoding, done) { done(new Error('private provider details')); }});
      };
      const form = multipart({ ...fields, variants });
      form.append('variantImages_0', new Blob([photo],{type:'image/png'}),'variant.png');
      const result = await call(method, method === 'POST' ? path : path + '/' + pb.id, b, form, 502);
      assert.equal(attempts, 2);
      assert.doesNotMatch(result.error,/private provider details/);
      assert.deepEqual(assets, originalAssets);
      assert.deepEqual(await Product.findById(pb.id).select('+managedImages').lean(), stored);
      assert.equal(await Product.countDocuments(),count);
    }
  } finally {
    cloudinary.uploader.upload_stream = stream;
  }
});

test('product image lifecycle accepts own retained images and cleans replacements and failed uploads',async()=>{
  const path = seller+'/products/'+pb.id;
  const original=[...assets];
  await call('PUT',path,b,multipart({existingImages:pa.images[0]}),400);
  assert.deepEqual([...assets],original);
  const invalid=multipart({name:'Invalid'});
  invalid.append('variantImages_0',new Blob(['x'],{type:'image/png'}),'x.png');
  await call('PUT',path,b,invalid,400);
  assert.deepEqual([...assets],original);
  const updated=await call('PUT',path,b,multipart({name:'Updated'}));
  assert.equal(updated.images.length,1);
  assert.ok(!assets.has(pb.images[0].replace('https://example.test/','')));
  assert.ok(assets.has(pa.images[0].replace('https://example.test/','')));
  assert.equal((await call('PUT',path,b,{existingImages:updated.images})).images[0],updated.images[0]);
  await call('DELETE',path,b);
  assert.equal(assets.size,1);
});

test('legacy catalog, admin orders, buyer history, analytics and paid checkout stay scoped',async()=>{
  await Order.create({storeId:b.store.id,userId:buyer.user.id,totalAmount:32});
  const foreign=await call('POST',seller+'/products',b,{...fields,category:'private'},201);
  assert.deepEqual((await call('GET','/products')).map(p=>p.id),[pa.id]);
  for(const method of ['GET','PUT','DELETE']) await call(method,'/products/'+foreign.id,a,method==='PUT'?fields:null,404);
  assert.deepEqual((await call('GET','/orders',a)).map(o=>o.id),[oa.id]);
  await call('PUT','/orders/'+ob.id+'/status',a,{status:'shipped'},404);
  assert.deepEqual((await call('GET','/orders/my-orders',buyer)).map(o=>o.id),[oa.id]);
  const analytics=await call('GET','/analytics');
  assert.equal(analytics.totalProducts,1); assert.equal(analytics.totalOrders,1);
  assert.deepEqual(analytics.productsPerCategory,[{category:'tees',count:1}]);
  await call('POST','/checkout',buyer,{items:[{productId:foreign.id,quantity:1}]},404);
  const checkout=await call('POST','/checkout',buyer,{items:[{productId:pa.id,quantity:2,price:1}],totalAmount:2});
  assert.equal(checkout.amount,14000);
  const payment={razorpay_order_id:checkout.id,razorpay_payment_id:'payment_test',
    razorpay_signature:createHmac('sha256',process.env.RAZOR_KEY_SECRET).update(checkout.id+'|payment_test').digest('hex')};
  await call('POST','/verify-payment',b,payment,404);
  getRazorpay().payments.fetch=async id=>({id,status:'captured',currency:'INR',order_id:checkout.id,amount:checkout.amount});
  const paid=await call('POST','/verify-payment',buyer,{...payment,items:[],totalAmount:1});
  assert.equal(paid.order.storeId,a.store.id); assert.equal(paid.order.totalAmount,140);
  assert.equal(paid.order.items[0].productId,pa.id);
  assert.equal((await call('POST','/verify-payment',buyer,payment)).order.id,paid.order.id);
  await Store.updateOne({_id:a.store._id},{$unset:{legacy:1}});
  try { await call('GET','/products',null,null,404); await call('POST','/products',a,fields,404); }
  finally { await Store.updateOne({_id:a.store._id},{legacy:true}); }
});

test('quota includes migrated rows, enforces concurrent last slot, deletion, expiration and downgrade',async()=>{
  const owner=await account('quota');
  const store=await Store.create({ownerId:owner.user._id,name:'Quota',slug:'quota'});
  const path=seller+'/products';
  const seed=n=>Product.insertMany(Array.from({length:n},()=>({...fields,storeId:store._id})));
  await seed(9);
  const compete=()=>Promise.all(Array.from({length:2},()=>fetch(url+path,{
    method:'POST',headers:{Authorization:'Bearer '+owner.token,'Content-Type':'application/json'},body:JSON.stringify(fields)
  })));
  const competing=await compete();
  assert.deepEqual(competing.map(r=>r.status).sort(),[201,402]);
  const last=await competing.find(r=>r.status===201).json();
  await call('DELETE',path+'/'+last.id,owner);
  await call('POST',path,owner,fields,201);
  await call('POST',path,owner,fields,402);
  const sub=await Subscription.create({userId:owner.user._id,plan:'basic',status:'active',currentPeriodEnd:new Date(Date.now()+86400000)});
  await seed(89);
  assert.deepEqual((await compete()).map(r=>r.status).sort(),[201,402]);
  await call('POST',path,owner,fields,402);
  await Subscription.updateOne({_id:sub._id},{currentPeriodEnd:new Date(0)});
  const one=await Product.findOne({storeId:store._id});
  await call('DELETE',path+'/'+one.id,owner);
  await call('POST',path,owner,fields,402);
  await Subscription.updateOne({_id:sub._id},{status:'cancelled',currentPeriodEnd:new Date(Date.now()+86400000)});
  await call('POST',path,owner,fields,402);
  assert.equal((await call('GET',path,owner)).length,99);
});

test('legacy carts preserve color and checkout charges the selected size price', async () => {
  const variant = color => ({ color, colorHex: '#000000', sizes: [{ size: 'M', stock: 5, price: color === 'Blue' ? 30 : 45 }] });
  const product = await call('POST','/products',a,{ ...fields, variants: [variant('Blue'), variant('Red')] },201);
  const item = { productId: product.id, name: product.name, quantity: 1, size: 'M', price: 1 };
  await call('POST','/cart/add',buyer,{ ...item, color: 'Blue' },201);
  const cart = await call('POST','/cart/sync',buyer,{ items: [{ ...item, color: 'Red' }] });
  assert.equal(cart.items.length,2);
  const changed = await call('PUT','/cart/update',buyer,{ ...item, color:'Red', quantity:2 });
  assert.deepEqual(changed.items.map(i=>[i.color,i.quantity]),[['Blue',1],['Red',2]]);
  assert.equal((await call('POST','/checkout',buyer,{items:changed.items})).amount,12000);
  await call('POST','/checkout',buyer,{items:[item]},400);
  const remaining = await call('DELETE','/cart/remove',buyer,{productId:product.id,size:'M',color:'Blue'});
  assert.deepEqual(remaining.items.map(i=>i.color),['Red']);
});
