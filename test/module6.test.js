// MODULE6_TEST_PORT=<disposable local mongod port> node --test test/module6.test.js
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
Object.assign(process.env, { DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID(),
  GOOGLE_OAUTH_CLIENT_ID:'fixture', GOOGLE_OAUTH_CLIENT_SECRET:'fixture', RAZOR_TEST_API_KEY:'rzp_test_fixture',
  RAZOR_KEY_SECRET:randomUUID(), RAZOR_WEBHOOK_SECRET:randomUUID(), RAZOR_BASIC_PLAN_ID:'plan_fixture' });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { getRazorpay } = await import('../routes/checkout.js');
const { Store, User, Product, Order, Cart, Subscription } = mongoose.models;
let listener, base, a, b, bag, foreign, loseResponse = false;
const remote = new Map();
const plan_id = process.env.RAZOR_BASIC_PLAN_ID;
const future = Math.floor(Date.now()/1000)+86400;
const product = {name:'Tea',category:'tea',basePrice:100};
const billing = '/api/billing', wa = '/api/public/alpha/whatsapp';

async function seller(slug) {
  const user = await User.create({email:slug+'@example.test'});
  return {user,token:signToken(user.id),store:await Store.create({ownerId:user.id,name:slug,slug,whatsapp:'+91 9876543210'})};
}
async function call(path, who, body, method = body ? 'POST' : 'GET') {
  const r = await fetch(base+path,{method,headers:{'content-type':'application/json',
    ...(who?{authorization:'Bearer '+who.token}:{})},body:JSON.stringify(body)});
  return {status:r.status,data:await r.json()};
}
function eventFor(id,event,patch={}) {
  return JSON.stringify({event:'subscription.'+event,created_at:Math.floor(Date.now()/1000),
    payload:{subscription:{entity:{...remote.get(id),...patch}}}});
}
async function webhook(raw,signature=createHmac('sha256',process.env.RAZOR_WEBHOOK_SECRET).update(raw).digest('hex')) {
  return (await fetch(base+billing+'/webhook',{method:'POST',headers:{'content-type':'application/json',
    ...(signature?{'x-razorpay-signature':signature}:{})},body:raw})).status;
}
before(async()=>{
  const port=Number(process.env.MODULE6_TEST_PORT || process.env.RELEASE_TEST_PORT); assert.ok(Number.isInteger(port)&&port>0&&port<65536);
  await mongoose.connect('mongodb://127.0.0.1:'+port+'/module6_'+randomUUID().replaceAll('-',''));
  await Promise.all(Object.values(mongoose.models).map(m=>m.init()));
  const rp=getRazorpay();
  rp.plans.fetch=async()=>({id:plan_id,period:'monthly',interval:1,item:{currency:'INR',amount:29900}});
  rp.subscriptions.create=async params=>{
    const entity={id:'sub_'+randomUUID(),status:'created',current_end:null,...params};
    remote.set(entity.id,entity);
    if(loseResponse){loseResponse=false;throw Error('simulated timeout');}
    return entity;
  };
  rp.subscriptions.fetch=async id=>structuredClone(remote.get(id));
  rp.subscriptions.all=async()=>({items:[...remote.values()]});
  listener=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});base='http://127.0.0.1:'+listener.address().port;
  a=await seller('alpha');b=await seller('bravo');
  bag=await Product.create({...product,storeId:a.store.id,variants:[{color:'Green',colorHex:'#123456',sizes:[{size:'L',price:125.5,stock:5}]}]});
  foreign=await Product.create({...product,storeId:b.store.id});
  await Product.insertMany(Array.from({length:9},()=>({...product,storeId:a.store.id})));
});
after(async()=>{if(listener)await new Promise(r=>listener.close(r));if(mongoose.connection.readyState===1)await mongoose.connection.dropDatabase();await mongoose.disconnect();});

test('checkout is seller-bound, handles concurrency, and only verified lifecycle changes enable benefits',async()=>{
  const create=()=>call(billing+'/subscribe',a,{});
  const state=async who=>(await call(billing+'/me',who)).data;
  const add=()=>call('/api/seller/products',a,product);
  const lines={items:[{productId:bag.id,color:'Green',size:'L',quantity:2,price:1,name:'fake'}]};
  assert.equal((await call(billing+'/me')).status,401);
  assert.equal((await call(billing+'/subscribe',null,{})).status,401);
  assert.equal((await call(billing+'/subscribe',a,{userId:b.user.id,plan:'basic'})).status,400);
  assert.equal((await state(a)).productCount,10);
  assert.equal((await add()).status,402);
  assert.equal((await call(wa,null,lines)).status,200);
  const concurrent=await Promise.all([create(),create(),create()]);
  assert.ok(concurrent.some(r=>r.status===200));assert.ok(concurrent.every(r=>[200,409].includes(r.status)));
  const id=(await create()).data.subscriptionId;assert.equal(remote.size,1);assert.ok(id);
  assert.equal((await state(a)).pending,true); assert.equal((await state(b)).pending,false);
  assert.equal((await add()).status,402);
  const entity=remote.get(id);
  Object.assign(entity,{status:'active',current_end:future});
  const activation=eventFor(id,'activated');
  for(const bad of [null,'abcd','0'.repeat(64)])assert.equal(await webhook(activation,bad),400);
  const signed=createHmac('sha256',process.env.RAZOR_WEBHOOK_SECRET).update(activation).digest('hex');
  assert.equal(await webhook(activation+' ',signed),400);
  assert.equal(await webhook(eventFor(id,'activated',{plan_id:'wrong'})),200);
  assert.equal((await state(a)).plan,'free');
  assert.equal(await webhook(activation),200);
  assert.equal((await state(a)).plan,'basic'); assert.equal((await state(b)).plan,'free');
  assert.equal((await add()).status,201);
  await Product.insertMany(Array.from({length:88},()=>({...product,storeId:a.store.id})));
  assert.equal((await add()).status,201);assert.equal((await add()).status,402);
  const eligible=await call(wa);
  assert.equal(eligible.data.eligible,true);
  const link=new URL((await call(wa,null,lines)).data.url);assert.equal(link.hostname,'wa.me');
  assert.equal(link.pathname,'/919876543210');assert.match(link.searchParams.get('text'),/Tea \/ Green \/ L × 2 @ ₹125.50 = ₹251.00/);
  assert.match(link.searchParams.get('text'),/Total: ₹251.00/);
  assert.equal((await call(wa,null,{items:[{productId:foreign.id,quantity:1}]})).status,404);
  assert.equal(await Order.countDocuments(),0);assert.equal(await Cart.countDocuments(),0);
  await Store.updateOne({_id:a.store.id},{whatsapp:'invalid'});assert.equal((await call(wa)).data.eligible,false);
  assert.equal((await call(wa,null,lines)).status,403);await Store.updateOne({_id:a.store.id},{whatsapp:'9876543210'});
  entity.current_end=future+86400;assert.equal(await webhook(eventFor(id,'charged')),200);
  assert.equal(await webhook(activation),200);assert.equal((await state(a)).currentPeriodEnd,new Date(entity.current_end*1000).toISOString());
  entity.status='halted';assert.equal(await webhook(eventFor(id,'halted')),200);
  assert.equal((await state(a)).plan,'free');assert.equal((await add()).status,402);assert.equal((await state(a)).productCount,100);
  entity.status='active';entity.current_end=future-172800;assert.equal(await webhook(eventFor(id,'activated')),200);
  assert.equal((await state(a)).plan,'free');assert.equal((await call(wa,null,lines)).status,200);
  entity.status='cancelled';assert.equal(await webhook(eventFor(id,'cancelled')),200);assert.equal(await webhook(activation),200);
  assert.equal((await state(a)).status,'cancelled');
  const replacement=(await create()).data.subscriptionId;assert.notEqual(replacement,id);
  assert.equal(await webhook(activation),200);assert.equal((await state(a)).status,'created');
  remote.get(replacement).status='completed';assert.equal(await webhook(eventFor(replacement,'completed')),200);
  assert.equal((await state(a)).status,'completed');
});

test('lost create response recovers only the matching attempt and ignores seller ID notes',async()=>{
  const before=remote.size; loseResponse=true;
  assert.equal((await call(billing+'/subscribe',b,{})).status,503);
  const row=await Subscription.findOne({userId:b.user.id});assert.equal(row.status,'creating');
  const wrong={id:'sub_other',plan_id,status:'active',current_end:future,notes:{userId:b.user.id}};
  assert.equal(await webhook(JSON.stringify({event:'subscription.activated',payload:{subscription:{entity:wrong}}})),200);
  assert.equal((await call(billing+'/me',b)).data.plan,'free');
  const recovered=await call(billing+'/subscribe',b,{});assert.equal(recovered.status,200);
  assert.equal(remote.get(recovered.data.subscriptionId).notes.billing_attempt,row.attemptId);
  assert.equal(remote.size,before+1);
});

test('local plan switching is store-scoped and independent of subscriptions and checkout', async () => {
  const owner = await seller('preview');
  await Product.insertMany(Array.from({ length: 10 }, () => ({ ...product, storeId: owner.store.id })));
  const endpoint = billing + '/development-plan';
  const testSwitch = plan => call(endpoint, owner, { plan });
  const previousEnv = process.env.NODE_ENV;
  const previousFlag = process.env.DEV_PLAN_SWITCHING;
  try {
    process.env.NODE_ENV = 'development';
    process.env.DEV_PLAN_SWITCHING = 'true';
    const providerCount = remote.size;
    assert.equal((await call(endpoint, null, { plan: 'basic' })).status, 401);
    assert.equal((await call(endpoint, owner, { plan: 'basic', storeId: b.store.id })).status, 400);
    assert.equal((await testSwitch('unknown')).status, 400);
    assert.equal((await testSwitch(['premium'])).status, 400);
    assert.equal((await call(endpoint, owner, { plan:'premium',storeId:a.store.id })).status,400);
    assert.equal((await call(endpoint+'?storeId='+b.store.id,owner,{plan:'premium'})).status,400);
    assert.equal((await call(billing + '/subscribe', owner, {})).status, 409);
    assert.equal((await call('/api/seller/products', owner, product)).status, 402);
    assert.equal((await testSwitch('basic')).status, 200);
    assert.equal((await call(billing + '/me', owner)).data.limit, 100);
    assert.equal((await call('/api/seller/overview', owner)).data.plan, 'basic');
    assert.equal((await call('/api/public/preview/whatsapp')).data.eligible, true);
    assert.equal((await call(billing + '/me', b)).data.plan, 'free');
    assert.equal((await call('/api/seller/products', owner, product)).status, 201);
    assert.equal((await testSwitch('free')).status, 200);
    assert.equal((await call(billing + '/me', owner)).data.productCount, 11);
    assert.equal((await call('/api/seller/products', owner, product)).status, 402);
    assert.equal((await call('/api/public/preview/whatsapp')).data.eligible, true);
    assert.equal(remote.size, providerCount);
    assert.equal(await Subscription.countDocuments({ userId: owner.user.id }), 0);
    assert.equal((await testSwitch('premium')).status,200);
    // A previously saved numeric Premium limit must not reappear after an upgrade.
    const { BillingCatalog, catalog } = await import('../models/BillingCatalog.js');
    const initial = await catalog();
    await BillingCatalog.create({ _id: 'monthly', revision: 1, items: initial.items.map(item =>
      item.id === 'premium' ? { ...item, productLimit: 500 } : item) });
    const preview=(await call(billing+'/me',owner)).data;
    assert.equal(preview.developmentSwitching,true);
    assert.equal(preview.plan,'premium');
    assert.equal(preview.limit,null);
    assert.equal(preview.features.whatsappOrdering,true);
    assert.deepEqual(preview.plans.map(p=>[p.id,p.price,p.productLimit]),[
      ['free',0,10],['basic',299,100],['premium',699,null],
    ]);
    assert.equal((await call('/api/seller/overview',owner)).data.limit,null);
    assert.equal((await call(billing+'/me',b)).data.plan,'free');
    assert.equal((await call(billing+'/subscribe',owner,{})).status,409);
    const site='/api/seller/website';
    const publicSite='/api/public/preview/website';
    const wa='/api/public/preview/whatsapp';
    assert.equal((await call(wa)).data.eligible,true);
    assert.equal((await call(publicSite)).data.features.whatsappOrdering,true);
    assert.deepEqual((await call(site,owner)).data.templates.map(t=>t.id),['orbit','eclipse','prism','relay','haven','filigree','aurelia','nexus','bloom','terra','velocity','maison','lumiere','confetti','pawprint','vista','halftone']);
    const publish=await call(site+'/publish',owner,{revision:0,draft:{template:'prism'}});
    assert.equal(publish.status,200);
    assert.equal((await call(publicSite)).data.template.id,'prism');
    await Product.insertMany(Array.from({length:488},()=>({...product,storeId:owner.store.id})));
    const create=()=>call('/api/seller/products',owner,product);
    assert.deepEqual((await Promise.all([create(),create()])).map(r=>r.status).sort(),[201,201]);
    const first=await Product.findOne({storeId:owner.store.id});
    const cart={items:[{productId:first.id,quantity:1}]};
    assert.equal((await call(wa,null,cart)).status,200);
    for(const lower of ['basic','free']){
      assert.equal((await testSwitch(lower)).status,200);
      assert.equal((await create()).status,402);
      assert.equal((await call(billing+'/me',owner)).data.productCount,501);
    }
    const item = '/api/seller/products/' + first.id;
    const edit = await call(item, owner, { ...product, name: 'Edited above quota' }, 'PUT');
    assert.equal(edit.status, 200);
    assert.equal((await call(item, owner)).data.name, 'Edited above quota');
    assert.equal((await call(wa,null,cart)).status,200);
    assert.equal((await call(publicSite)).data.template.id,'orbit');
    assert.equal((await call(item, owner, undefined, 'DELETE')).status, 200);
    assert.equal((await call(billing + '/me', owner)).data.productCount, 500);
    assert.equal((await create()).status, 402);
    assert.equal((await call(site+'/publish',owner,{revision:1,draft:{template:'eclipse'}})).status,402);
    assert.equal((await testSwitch('premium')).status,200);
    assert.equal((await call(publicSite)).data.template.id,'prism');
    assert.equal((await create()).status, 201);
    assert.equal((await create()).status, 201);
    assert.equal(await Subscription.countDocuments({userId:owner.user.id}),0);
    assert.equal(remote.size,providerCount);
    for (const [environment, flag] of [['production','true'], ['development','false']]) {
      process.env.NODE_ENV = environment;
      process.env.DEV_PLAN_SWITCHING = flag;
      assert.equal((await testSwitch('basic')).status, 404);
      assert.equal((await testSwitch('premium')).status,404);
      assert.equal((await call(billing+'/me',owner)).data.developmentSwitching,false);
      assert.equal((await call(billing+'/me',owner)).data.plan,'free');
      assert.equal((await call(wa)).data.eligible,true);
      assert.equal((await call(wa,null,cart)).status,404); // Product was deleted above.
      assert.equal((await call(publicSite)).data.template.id,'orbit');
      assert.equal((await call(billing + '/me', owner)).data.status, 'inactive');
      assert.equal((await call('/api/seller/products', owner, product)).status, 402);
    }
  } finally {
    if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv;
    if (previousFlag === undefined) delete process.env.DEV_PLAN_SWITCHING; else process.env.DEV_PLAN_SWITCHING = previousFlag;
  }
});
