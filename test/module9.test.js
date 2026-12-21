import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'test', JWT_SECRET: randomUUID(),
  GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
  CLOUDINARY_CLOUD_NAME: 'fixture', CLOUDINARY_API_KEY: 'fixture', CLOUDINARY_SECRET: 'fixture',
});
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { default: cloud } = await import('../config/cloudinary.js');
const { User, Store, Product, Subscription, StoreContent, WebsiteAsset } = mongoose.models;
let listener, base;
const root = '/api/seller/website';
const uploads = [];

before(async () => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Supply a disposable MongoDB port');
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/website_' + randomUUID().replaceAll('-', ''));
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  listener = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  base = 'http://127.0.0.1:' + listener.address().port;
  cloud.uploader.upload_stream = (options, callback) => ({
    end() {
      uploads.push(options.folder);
      const id = options.folder + '/' + randomUUID();
      callback(null, { secure_url: 'https://images.example.test/' + id + '.png', public_id: id });
    },
  });
  cloud.uploader.destroy = async () => assert.fail('Draft edits must never delete images');
});
after(async () => {
  if (listener) await new Promise(resolve => listener.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

async function seller(slug) {
  const user = await User.create({ email: slug + '@example.test' });
  const store = await Store.create({ name: slug, slug, ownerId: user.id });
  const product = await Product.create({ name: slug, category: slug, basePrice: 10, storeId: store.id });
  return { user, store, product, token: signToken(user.id) };
}
async function request(owner, path = root, method = 'GET', body) {
  const form = body instanceof FormData;
  const result = await fetch(base + path, {
    method, headers: {
      ...(owner && { Authorization: 'Bearer ' + owner.token }),
      ...(!form && { 'Content-Type': 'application/json' }),
    },
    body: form ? body : JSON.stringify(body),
  });
  const data = await result.json();
  if (!result.ok) assert.deepEqual(Object.keys(data), ['error']);
  return { status: result.status, data };
}
const save = (owner, revision, draft) => request(owner, root + '/draft', 'PUT', { revision, draft });

test('website access requires an owner, returns defaults without writes, and keeps drafts private', async () => {
  const user = await User.create({ email: 'nostore@example.test' });
  assert.equal((await request()).status, 401);
  assert.equal((await save(null, 0, { template: 'orbit' })).status, 401);
  assert.equal((await request({ token: signToken(user.id) })).status, 404);
  const a = await seller('alpha'), b = await seller('bravo');
  const initial = (await request(a)).data;
  assert.equal(initial.revision, 0);
  assert.equal(initial.lastPublishedAt, null);
  assert.equal(initial.draft.policies.privacyPolicy.enabled, false);
  assert.equal(await StoreContent.countDocuments(), 0);
  assert.equal((await request(b, root + '?storeId=' + a.store.id)).status, 400);
  const update = await save(a, 0, {
    branding: { primaryColor: '#2266AA' }, hero: { heading: 'Secret headline', buttonLink: '/products?category=alpha' },
    about: { enabled: true, description: 'Alpha story' }, contact: { email: 'public@example.test' },
    homepage: { featuredProductIds: [a.product.id], featuredCategorySections: [{ category: 'Alpha' }] },
    faq: { items: [{ question: 'Sizes?', answer: 'Small' }] },
  });
  assert.equal(update.status, 200);
  assert.deepEqual((await request(a)).data, update.data);
  assert.equal(update.data.revision, 1);
  assert.equal(update.data.draft.homepage.featuredCategorySections[0].category, 'alpha');
  assert.equal((await save(b, 0, { about: { description: 'Bravo story' } })).status, 200);
  assert.equal((await request(a)).data.draft.about.description, 'Alpha story');
  assert.equal((await request(b)).data.draft.hero.heading, '');
  const publicStore = await request(null, '/api/public/alpha');
  assert.equal(publicStore.status, 200);
  assert.doesNotMatch(JSON.stringify(publicStore.data), /Secret headline|Alpha story|@example.test/);
  assert.equal((await StoreContent.findOne({ storeId: a.store.id })).published, null);
});

test('invalid fields, unsafe links and foreign catalog references cannot modify the saved draft', async () => {
  const a = await seller('tea'), b = await seller('books');
  const first = await save(a, 0, { hero: { heading: 'Tea' } });
  assert.equal(first.status, 200);
  for (const invalid of [
    { ownerId: b.user.id }, { storeId: b.store.id }, { plan: 'basic' }, { slug: 'books' },
    { hero: { storeId: b.store.id } }, { branding: { primaryColor: 'red;display:none' } },
    { branding: { headingFont: 'Untrusted' } }, { about: { description: '<script>test</script>' } },
    { contact: { enabled: 'true' } }, { contact: { mapLink: 'bad' } }, { contact: { mapLink: 'https://example.test/' } },
    { socialLinks: { instagram: 'https://instagram.com.example.test' } }, { hero: { buttonLink: '/s/books' } },
    { announcement: { link: 'javascript:alert(1)' } }, { announcement: { link: '//outside.test' } },
    { homepage: { featuredProductIds: ['bad'] } }, { homepage: { featuredProductIds: [a.product.id, a.product.id] } },
    { homepage: { sectionOrder: ['hero', 'hero'] } }, { template: 'other' }, { seo: { socialSharingImage: 'data:text/html,hi' } },
  ]) assert.equal((await save(a, 1, invalid)).status, 400, JSON.stringify(invalid));
  for (const foreign of [
    { homepage: { featuredProductIds: [b.product.id] } },
    { homepage: { featuredCategorySections: [{ category: 'books' }] } },
    { hero: { buttonLink: '/products/' + b.product.id } },
    { homepage: { promotionalBanners: [{ buttonLink: '/products?category=books' }] } },
  ]) assert.equal((await save(a, 1, foreign)).status, 404);
  assert.deepEqual((await request(a)).data, first.data);
});

test('one Free and three Basic choices follow subscription expiry and development switching', async () => {
  const a = await seller('wear');
  const choices = async () => (await request(a)).data.templates.map(t => t.id);
  assert.deepEqual(await choices(), ['orbit']);
  assert.equal((await save(a, 0, { template: 'prism' })).status, 402);
  const sub = await Subscription.create({ userId: a.user.id, plan: 'basic', status: 'active',
    currentPeriodEnd: new Date(Date.now() + 86400000) });
  assert.deepEqual(await choices(), ['orbit', 'eclipse', 'prism', 'relay', 'haven', 'filigree']);
  assert.equal((await save(a, 0, { template: 'eclipse' })).data.draft.template, 'eclipse');
  assert.equal((await save(a, 1, { template: 'prism' })).data.draft.template, 'prism');
  await Subscription.updateOne({ _id: sub.id }, { currentPeriodEnd: new Date(0) });
  const fallback = (await request(a)).data;
  assert.equal(fallback.draft.template, 'orbit');
  assert.equal(fallback.usingFallback, true);
  assert.equal((await save(a, 2, { template: 'eclipse' })).status, 402);
  assert.equal((await save(a, 2, { ...fallback.draft, hero: { heading: 'On Free' } })).status, 200);
  try {
    process.env.NODE_ENV = 'development';
    process.env.DEV_PLAN_SWITCHING = 'true';
    await Store.updateOne({ _id: a.store.id }, { developmentPlan: 'basic' });
    const restored = (await request(a)).data;
    assert.equal(restored.draft.template, 'prism');
    assert.equal(restored.draft.hero.heading, 'On Free');
    await Store.updateOne({ _id: a.store.id }, { developmentPlan: 'free' });
    assert.deepEqual(await choices(), ['orbit']);
  } finally {
    process.env.NODE_ENV = 'test';
    delete process.env.DEV_PLAN_SWITCHING;
  }
});

test('two simultaneous saves cannot create duplicate content or overwrite newer fields', async () => {
  const a = await seller('design');
  for (const revision of [0, 1]) {
    const results = await Promise.all(['One', 'Two'].map(heading => save(a, revision, { hero: { heading } })));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual((await request(a)).data, results.find(r => r.status === 200).data);
  }
  assert.equal(await StoreContent.countDocuments({ storeId: a.store.id }), 1);
  const { draft } = (await request(a)).data;
  const other = await save(a, 2, { hero: { subheading: 'Still here' } });
  assert.equal(other.data.draft.hero.heading, draft.hero.heading);
  assert.equal((await save(a, 1, { hero: { heading: 'Stale' } })).status, 409);
});

test('Cloudinary uploads are authenticated, store-bound and independent of draft saves', async () => {
  const a = await seller('photo'), b = await seller('poster');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWPQDmnUDmlkgFAAGrYEASSJDc8AAAAASUVORK5CYII=', 'base64');
  function upload(owner, fields = {}, bytes = png) {
    const form = new FormData();
    for (const [key, value] of Object.entries({ folder: 'banners', ...fields })) form.append(key, value);
    form.append('image', new Blob([bytes], { type: 'image/png' }), 'hero.png');
    return request(owner, root + '/upload', 'POST', form);
  }
  assert.equal((await upload(null)).status, 401);
  assert.equal((await upload(a, { storeId: b.store.id })).status, 400);
  assert.equal((await upload(a, { folder: '../other' })).status, 400);
  assert.equal((await upload(a, {}, 'not a png')).status, 400);
  assert.equal((await upload(a, {}, Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
  assert.equal(uploads.length, 0);
  const result = await upload(a);
  assert.equal(result.status, 201);
  const { url } = result.data;
  assert.deepEqual(uploads, ['stores/' + a.store.id + '/banners']);
  assert.equal((await request(a)).data.revision, 0);
  assert.equal((await save(b, 0, { hero: { desktopImage: url } })).status, 404);
  assert.equal((await save(a, 0, { hero: { desktopImage: url } })).status, 200);
  await StoreContent.updateOne({ storeId: a.store.id }, {
    published: (await request(a)).data.draft, lastPublishedAt: new Date(),
  });
  const replacement = await upload(a);
  assert.equal((await save(a, 0, { hero: { desktopImage: replacement.data.url } })).status, 409);
  assert.equal((await request(a)).data.draft.hero.desktopImage, url);
  assert.equal((await save(a, 1, { hero: { desktopImage: replacement.data.url } })).status, 200);
  assert.equal(await WebsiteAsset.countDocuments({ storeId: a.store.id }), 2);
  assert.equal((await StoreContent.findOne({ storeId: a.store.id })).published.hero.desktopImage, url);
  cloud.uploader.upload_stream = () => { throw new Error('Private provider message'); };
  const failed = await upload(a);
  assert.equal(failed.status, 502);
  assert.doesNotMatch(failed.data.error, /Private provider/);
  cloud.config({ api_key: '' });
  assert.equal((await upload(a)).status, 503);
  assert.equal((await request(a)).data.draft.hero.desktopImage, replacement.data.url);
});

test('publishing is atomic, private until published and plan-aware on every public read', async () => {
  const a = await seller('studio'), b = await seller('studio-two');
  const path = '/api/public/studio/website';
  const read = async () => (await request(null, path)).data;
  const publish = (revision, draft) => request(a, root + '/publish', 'POST', { revision, draft });
  const initial = await read();
  assert.equal(initial.template.id, 'orbit');
  assert.equal((await request(null, root + '/publish', 'POST', { revision: 0 })).status, 401);
  assert.equal((await publish(0, { template: 'eclipse' })).status, 402);
  assert.equal((await save(a, 0, { hero: { heading: 'Launch' }, contact: { enabled: false, email: 'hidden@example.test' } })).status, 200);
  assert.deepEqual(await read(), initial);
  assert.equal((await publish(1)).status, 200);
  const live = await read();
  assert.equal(live.hero.heading, 'Launch');
  assert.equal(live.contact, null);
  assert.doesNotMatch(JSON.stringify(live), /@example.test|ownerId|revision|draft/);
  assert.deepEqual((await request(null, '/api/public/studio-two/website')).data, initial);
  assert.equal((await publish(1, { hero: { heading: 'Stale' } })).status, 409);
  assert.equal((await publish(2, { hero: { buttonLink: '/products/' + b.product.id } })).status, 404);
  assert.equal((await save(a, 2, { hero: { heading: 'Upcoming' } })).status, 200);
  assert.deepEqual(await read(), live);
  const sub = await Subscription.create({ userId: a.user.id, plan: 'basic', status: 'active',
    currentPeriodEnd: new Date(Date.now() + 86400000) });
  assert.equal((await publish(3, { template: 'eclipse' })).status, 200);
  assert.equal((await read()).template.id, 'eclipse');
  await Subscription.updateOne({ _id: sub.id }, { currentPeriodEnd: new Date(0) });
  assert.equal((await read()).template.id, 'orbit');
  assert.equal((await read()).hero.heading, 'Upcoming');
  await Store.updateOne({ _id: a.store.id }, { isActive: false });
  assert.equal((await request(null, path)).status, 404);
});

test('template catalog, ownership, locked writes and reversible three-tier publishing', async () => {
  const ids = ['orbit', 'eclipse', 'prism', 'relay', 'haven', 'filigree', 'aurelia', 'nexus', 'bloom', 'terra', 'velocity', 'maison', 'lumiere', 'confetti', 'pawprint', 'vista', 'halftone'];
  const owner = await seller('patterns'), other = await seller('different');
  const editor = async () => (await request(owner)).data;
  const live = async () => (await request(null, '/api/public/patterns/website')).data;
  const publish = (revision, draft) => request(owner, root + '/publish', 'POST', { revision, draft });
  const switchTo = async (plan, limit) => {
    const result = await request(owner, '/api/billing/development-plan', 'POST', { plan });
    assert.equal(result.status, 200);
    const state = await editor();
    assert.deepEqual(state.templates.map(t => t.id), ids.slice(0, limit));
    assert.deepEqual(state.catalog.map(t => t.id), ids);
    assert.deepEqual(state.templateAccess, { free: ids.slice(0, 1), basic: ids.slice(0, 6), premium: ids });
    assert.equal(state.publishedTemplate, (await live()).template.id);
    return state;
  };
  try {
    process.env.NODE_ENV = 'development';
    process.env.DEV_PLAN_SWITCHING = 'true';
    for (const [plan, count] of [['free', 1], ['basic', 6]]) {
      await switchTo(plan, count);
      for (const template of ids.slice(count)) {
        assert.equal((await save(owner, 0, { template })).status, 402);
        assert.equal((await publish(0, { template })).status, 402);
      }
      assert.equal((await publish(0, { fallbackTemplate: 'lumiere' })).status, 400);
      assert.equal((await editor()).revision, 0);
    }
    await switchTo('premium', 17);
    const image = 'https://images.example.test/patterns.jpg';
    await WebsiteAsset.create({ storeId: owner.store.id, url: image, publicId: 'patterns' });
    assert.equal((await save(owner, 0, { template: 'bloom',
      hero: { desktopImage: image, heading: 'Our spring edit', buttonText: 'Browse the collection' },
      labels: { featured: 'Chosen by our team' },
      homepage: { featuredProductIds: [owner.product.id] },
      branding: { primaryColor: '#373844', headingFont: 'DM Sans' } })).status, 200);
    assert.equal((await live()).template.id, 'orbit');
    assert.equal((await editor()).draft.template, 'bloom');
    let revision = 1;
    for (const template of ids) {
      assert.equal((await publish(revision++, { template })).status, 200);
      const site = await live();
      assert.equal(site.template.id, template);
      assert.equal(site.hero.heading, 'Our spring edit');
      assert.equal(site.hero.buttonText, 'Browse the collection');
      assert.equal(site.hero.desktopImage, image);
      assert.equal(site.labels.featured, 'Chosen by our team');
      assert.deepEqual(site.homepage.featuredProductIds, [owner.product.id]);
    }
    assert.equal((await request(other)).data.revision, 0);
    assert.equal((await save(other, 0, { hero: { desktopImage: image } })).status, 404);
    assert.equal((await publish(revision++, { template: 'lumiere' })).status, 200);
    const fallback = await switchTo('basic', 6);
    assert.equal(fallback.retainedTemplate, 'Lumière');
    assert.equal(fallback.draft.template, 'orbit');
    assert.equal((await publish(revision, { template: 'lumiere' })).status, 402);
    assert.equal((await publish(revision++, { template: 'prism' })).status, 200);
    assert.equal((await live()).template.id, 'prism');
    assert.equal((await switchTo('free', 1)).draft.template, 'orbit');
    assert.equal((await publish(revision++, { hero: { heading: 'Updated on Free' } })).status, 200);
    assert.equal((await live()).template.id, 'orbit');
    assert.equal((await switchTo('basic', 6)).draft.template, 'prism');
    assert.equal((await live()).template.id, 'prism');
    assert.equal((await switchTo('premium', 17)).draft.template, 'lumiere');
    const restored = await live();
    assert.equal(restored.template.id, 'lumiere');
    assert.equal(restored.hero.heading, 'Updated on Free');
    assert.equal(restored.hero.desktopImage, image);
    assert.equal(restored.branding.primaryColor, '#373844');
    assert.equal(restored.branding.headingFont, 'DM Sans');
  } finally {
    process.env.NODE_ENV = 'test';
    delete process.env.DEV_PLAN_SWITCHING;
  }
});

test('storefront slides, policy visibility and publication stay scoped to the current store', async () => {
  const owner = await seller('atelier-studio');
  const other = await seller('neighbour-studio');
  const read = async () => (await request(null, '/api/public/atelier-studio/website')).data;
  for (const slideSeconds of [0, 3, 4.2, 13, '5']) {
    assert.equal((await save(owner, 0, { homepage: { slideSeconds } })).status, 400);
  }
  const foreign = { promotionalBanners: [{ heading: 'Look', buttonLink: '/products/' + other.product.id }] };
  assert.equal((await save(owner, 0, { homepage: foreign })).status, 404);
  const draft = {
    homepage: { slideSeconds: 5, autoplay: false, showPromotionalBanners: false,
      promotionalBanners: [{ heading: 'Hidden campaign' }] },
    faq: { enabled: false, items: [{ question: 'Hidden question', answer: 'Hidden answer' }] },
    policies: { shippingPolicy: { enabled: true, content: 'Dispatch within two days' },
      returnPolicy: { enabled: false, content: 'Hidden policy' } },
    seo: { title: 'Atelier' },
  };
  assert.equal((await save(owner, 0, draft)).status, 200);
  assert.equal((await read()).seo.title, '');
  assert.equal((await request(owner, root + '/publish', 'POST', { revision: 1 })).status, 200);
  const shop = await read();
  assert.equal(shop.seo.title, 'Atelier');
  assert.equal(shop.homepage.autoplay, false);
  assert.equal(shop.homepage.slideSeconds, 5);
  assert.equal(shop.faq, null);
  assert.equal(shop.policies.shippingPolicy.content, draft.policies.shippingPolicy.content);
  assert.doesNotMatch(JSON.stringify(shop), /Hidden/);
  assert.equal((await request(owner)).data.draft.homepage.promotionalBanners[0].heading, 'Hidden campaign');
});

test('seller page text is private until published, scoped to the store, and limited to display fields', async () => {
  const owner = await seller('pages'), second = await seller('neighbor');
  const read = async () => (await request(null, '/api/public/pages/website')).data;
  const publish = (revision, draft) => request(owner, root + '/publish', 'POST', { revision, draft });
  const labels = {
    catalogTitle: 'Summer collection', productNote: 'Made by hand', addToCart: 'Add to bag',
    cartNote: 'Packed without plastic', checkoutNote: 'Allow two working days', thankYou: 'See you soon',
    contactIntro: 'Private contact copy', faqIntro: 'Private FAQ copy',
  };
  for (const invalid of [{ checkoutNote: '<html>' }, { productNote: 'x'.repeat(321) },
    { checkoutTitle: 'y'.repeat(51) }, { totalAmount: '0' }, { paymentMethod: 'paid' }]) {
    assert.equal((await save(owner, 0, { labels: invalid })).status, 400);
  }
  assert.equal((await save(owner, 0, { labels })).status, 200);
  assert.equal((await read()).labels.catalogTitle, '');
  assert.equal((await request(second)).data.draft.labels.checkoutNote, '');
  assert.equal((await publish(1, { labels: { cartTitle: 'Your bag' } })).status, 200);
  const live = await read();
  assert.equal(live.labels.cartTitle, 'Your bag');
  assert.equal(live.labels.productNote, labels.productNote);
  assert.equal(live.labels.checkoutNote, labels.checkoutNote);
  assert.doesNotMatch(JSON.stringify(live), /Private contact copy|Private FAQ copy/);
  assert.equal((await publish(2, { contact: { enabled: true, phone: '1234567890' },
    faq: { enabled: true, items: [{ question: 'When?', answer: 'Tomorrow' }] } })).status, 200);
  const published = await read();
  for (const [key, value] of Object.entries(labels)) assert.equal(published.labels[key], value);
  assert.equal((await save(owner, 3, { labels: { addToCart: '' } })).status, 200);
  assert.equal((await read()).labels.addToCart, 'Add to bag');
  assert.equal((await publish(4)).status, 200);
  assert.equal((await read()).labels.addToCart, '');
});

test('editable accents, tenant-scoped spotlights and disabled fields stay private', async () => {
  const shop = await seller('lookbook'), foreign = await seller('outside');
  const publish = (revision, draft) => request(shop, root + '/publish', 'POST', { revision, draft });
  const read = async () => (await request(null, '/api/public/lookbook/website')).data;
  const homepage = { spotlightId: shop.product.id };
  assert.equal((await save(shop, 0, { accents: { unknown: { caption: 'Bad' } } })).status, 400);
  assert.equal((await save(shop, 0, { labels: { products: '<script>' } })).status, 400);
  assert.equal((await save(shop, 0, { homepage: { spotlightId: foreign.product.id } })).status, 404);
  assert.equal((await save(shop, 0, { homepage: { promotionalBanners: [
    { buttonLink: '/products/' + foreign.product.id },
  ] } })).status, 404);
  const accents = { orbit: { caption: 'Summer' }, vista: { benefits: ['Future campaign'] } };
  assert.equal((await save(shop, 0, { labels: { products: 'Shop' }, accents, homepage })).status, 200);
  assert.doesNotMatch(JSON.stringify(await read()), /Summer|Future campaign/);
  assert.equal((await publish(1)).status, 200);
  const live = await read();
  assert.equal(live.labels.products, 'Shop');
  assert.deepEqual(Object.keys(live.accents), ['orbit']);
  assert.equal(live.accents.orbit.caption, 'Summer');
  assert.equal(live.homepage.spotlightId, shop.product.id);
  assert.equal((await publish(2, { template: 'vista' })).status, 402);
  assert.deepEqual(await read(), live);
  assert.equal((await publish(2, { hero: { enabled: false } })).status, 200);
  assert.deepEqual((await read()).accents, {});
  assert.equal((await read()).homepage.spotlightId, '');
  assert.equal((await request(shop)).data.draft.accents.vista.benefits[0], 'Future campaign');
});

test('a legacy snapshot upgrades on write and revision-only publishing respects expiry', async () => {
  const shop = await seller('old-snapshot');
  const legacy = { template: 'orbit', hero: { heading: 'Original story' } };
  await StoreContent.collection.insertOne({ storeId: shop.store._id, revision: 4, draft: legacy, published: legacy });
  const live = async () => (await request(null, '/api/public/old-snapshot/website')).data;
  const draft = (await request(shop)).data.draft;
  assert.equal(draft.hero.heading, 'Original story');
  assert.equal(draft.homepage.spotlightId, '');
  assert.deepEqual(draft.accents.relay.benefits, []);
  const sub = await Subscription.create({ userId: shop.user.id, plan: 'basic', status: 'active',
    currentPeriodEnd: new Date(Date.now() + 86400000) });
  assert.equal((await save(shop,4,{template:'relay',accents:{relay:{caption:'New collection'}}})).status,200);
  await Subscription.updateOne({_id:sub.id},{currentPeriodEnd:new Date(0)});
  assert.equal((await request(shop,root+'/publish','POST',{revision:5})).status,200);
  const free = await live();
  assert.equal(free.template.id,'orbit');
  assert.equal(free.hero.heading,'Original story');
  assert.equal(free.accents.relay,undefined);
  await Subscription.updateOne({_id:sub.id},{currentPeriodEnd:new Date(Date.now()+86400000)});
  assert.equal((await live()).template.id,'relay');
  assert.equal((await live()).accents.relay.caption,'New collection');
});
