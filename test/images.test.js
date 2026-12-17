import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { preparePhoto, verifyInlinePhoto } from '../services/image.js';
import { validateHost } from '../config/release.js';

const generate = (format, width = 12) => sharp({
  create: { width, height: 18, channels: 3, background: 'red' },
}).toFormat(format).toBuffer();

test('uploads decode real JPEG, PNG and WebP, reject damaged or mismatched bytes and resize large photos', async () => {
  for (const format of ['jpeg', 'png', 'webp']) {
    const buffer = await generate(format, 3500);
    const mimetype = 'image/' + format;
    const result = await preparePhoto({buffer, mimetype});
    const info = await sharp(result.bytes).metadata();
    assert.equal(info.width, 3200);
    assert.equal(info.format, format);
    await assert.rejects(preparePhoto({buffer:buffer.subarray(0, 20), mimetype}), {status:400});
    await assert.rejects(preparePhoto({buffer, mimetype: format === 'jpeg' ? 'image/png' : 'image/jpeg'}), {status:400});
  }
  await assert.rejects(verifyInlinePhoto('data:image/jpeg;base64,/9j/aGVsbG8='), {status:400});
  for (const NODE_ENV of ['production','staging']) {
    assert.throws(() => validateHost({NODE_ENV,IMAGE_STORAGE:'local'}),/IMAGE_STORAGE/);
  }
});

test('explicit development storage persists images and enforces ownership and cleanup', async t => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Supply a disposable MongoDB port');
  Object.assign(process.env, {
    NODE_ENV:'development', IMAGE_STORAGE:'local', BIND_HOST:'127.0.0.1', DOTENV_CONFIG_PATH:'/dev/null',
    JWT_SECRET:randomUUID(), GOOGLE_OAUTH_CLIENT_ID:'test', GOOGLE_OAUTH_CLIENT_SECRET:'test',
  });
  const { app } = await import('../server.js');
  const { signToken } = await import('../middleware/auth.js');
  const { deleteImage } = await import('../config/cloudinary.js');
  const { User, Store, WebsiteAsset, Product } = mongoose.models;
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/images_' + randomUUID().replaceAll('-',''));
  let listener;
  const cleanup = new Set();
  t.after(async () => {
    if (listener?.listening) await new Promise(resolve => listener.close(resolve));
    await Promise.allSettled([...cleanup].map(deleteImage));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const start = port => new Promise(resolve => {
    listener = app.listen(port, '127.0.0.1', resolve);
  });
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  await start(0);
  process.env.PORT = String(listener.address().port);
  const api = 'http://127.0.0.1:' + process.env.PORT;
  async function seller(slug) {
    const owner = await User.create({ email: slug + '@example.test' });
    await Store.create({name:slug, slug, ownerId:owner._id});
    return signToken(owner.id);
  }
  const a = await seller('first'), b = await seller('second');
  const image = new Blob([await generate('webp')], {type:'image/webp'});
  const request = async (method, path, token, data, status=200) => {
    const headers = {Connection:'close',Authorization:'Bearer ' + token};
    if (data && !(data instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      data = JSON.stringify(data);
    }
    const res = await fetch(api + path, {method,headers,body:data});
    const result = await res.json();
    assert.equal(res.status,status, path + ' ' + (result.error || res.status));
    return result;
  };
  const read = async url => {
    assert.ok(url.startsWith(api + '/local-images/'));
    cleanup.add(url.slice((api + '/local-images/').length));
    const res = await fetch(url,{headers:{Connection:'close'}});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('content-type'),'image/webp');
    assert.equal((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width,12);
  };
  const products = '/api/seller/products';
  const body = new FormData();
  for (const [key,value] of Object.entries({name:'Boots',basePrice:100,category:'shoes'})) body.append(key,value);
  body.append('images',image,'../boots.webp');
  const product = await request('POST',products,a,body,201);
  await read(product.images[0]);
  const path = products + '/' + product.id;
  await request('PUT',path,b,body,404);
  body.append('images',new Blob(['broken'],{type:'image/webp'}),'broken.webp');
  await request('PUT',path,a,body,400);
  assert.deepEqual((await Product.findById(product.id)).images,product.images);
  const website = '/api/seller/website';
  const form = new FormData();
  form.append('image',image,'sharing.webp');
  form.append('folder','seo');
  const {url} = await request('POST',website+'/upload',a,form,201);
  await read(url);
  assert.ok(await WebsiteAsset.exists({url}));
  const publish = {revision:0,draft:{seo:{socialSharingImage:url}}};
  await request('POST',website+'/publish',b,publish,404);
  await request('POST',website+'/publish',a,publish);
  const avatarPath = '/api/public/first/account/avatar';
  form.delete('folder');
  const {avatar} = await request('POST',avatarPath,b,form);
  await read(avatar);
  await new Promise(resolve => listener.close(resolve));
  await start(Number(process.env.PORT));
  await read(url);
  await read(product.images[0]);
  await request('DELETE',avatarPath,b);
  await request('DELETE',path,a);
  for (const src of [product.images[0], avatar]) assert.equal((await fetch(src)).status,404);
  assert.equal((await fetch(api+'/local-images/.env')).status,404);
});
