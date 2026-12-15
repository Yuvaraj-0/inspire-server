// MODULE5_TEST_PORT=<disposable local MongoDB port> node --test test/module5.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
Object.assign(process.env, { DOTENV_CONFIG_PATH:'/dev/null', JWT_SECRET:randomUUID(),
  GOOGLE_OAUTH_CLIENT_ID:'fixture', GOOGLE_OAUTH_CLIENT_SECRET:'fixture' });
const { app }=await import('../server.js');
const { signToken }=await import('../middleware/auth.js');
const { Store, Product, Order, User, Subscription }=mongoose.models;

test('seller overview authenticates, scopes totals and recent orders, and resolves effective plan',async t=>{
  const port=Number(process.env.MODULE5_TEST_PORT || process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port>0 && port<65536);
  await mongoose.connect('mongodb://127.0.0.1:'+port+'/module5_'+randomUUID().replaceAll('-',''));
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  await Promise.all(Object.values(mongoose.models).map(m=>m.init()));
  const listener=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>new Promise(resolve=>listener.close(resolve)));
  const get=async token=>{
    const r=await fetch('http://127.0.0.1:'+listener.address().port+'/api/seller/overview',{
      headers:token?{authorization:'Bearer '+token}:{}
    });
    return {status:r.status,body:await r.json()};
  };
  assert.equal((await get()).status,401);
  const a=await User.create({email:'a@example.test'}), b=await User.create({email:'b@example.test'});
  const token=signToken(a.id);
  assert.equal((await get(token)).status,404);
  const store=await Store.create({ownerId:a.id,name:'One',slug:'one'});
  const other=await Store.create({ownerId:b.id,name:'Two',slug:'two'});
  await Product.insertMany(Array.from({length:14},()=>({name:'Top',storeId:store.id,basePrice:10,category:'tees'})));
  const orders=await Order.insertMany(Array.from({length:6},(_,i)=>({storeId:store.id,totalAmount:i,createdAt:new Date(2020,0,i+1)})));
  await Order.create({storeId:other.id,totalAmount:100});
  const free=(await get(token)).body;
  assert.deepEqual([free.plan,free.limit,free.productCount,free.orderCount],['free',10,14,6]);
  assert.deepEqual(free.recentOrders.map(o=>o.id),orders.reverse().slice(0,5).map(o=>o.id));
  const second=(await get(signToken(b.id))).body;
  assert.equal(second.productCount,0);assert.equal(second.orderCount,1);
  const sub=await Subscription.create({userId:a.id,plan:'basic',status:'active',currentPeriodEnd:new Date(Date.now()+86400000)});
  assert.equal((await get(token)).body.limit,100);
  await Subscription.updateOne({_id:sub.id},{currentPeriodEnd:new Date(0)});
  assert.equal((await get(token)).body.limit,10);
});
