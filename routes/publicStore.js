import {designs,jobs} from './designs.js';
import {publicProduct} from '../models/Personalization.js';
import {casesFor} from './returns.js';
import { guestProof } from '../services/returnTerms.js';
import {serial,persistOrder} from '../services/inventory.js';
import {notices} from '../platform/router.js';
import { Router } from 'express';
import {branding, connectedHost} from '../premium/identity.js';
import {method,confirmations} from '../premium/payments.js';
import {shop} from '../premium/index.js';
import {ratings} from '../premium/reviews.js';
import account from './account.js';
import {unsubscribe,completed} from '../premium/customers.js';
import { protect, optionalAuth } from '../middleware/auth.js';
import { checkoutFields, matchesLegacyRequest } from '../services/storeCheckout.js';
import {combineLines} from '../premium/lines.js';
import {priced,settleCoupon,hash} from '../premium/coupons.js';
import Store, { STORE_SLUG_PATTERN, RESERVED_STORE_SLUGS } from '../models/Store.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import { whatsappNumber } from '../services/billing.js';
import { fail, planFor } from '../middleware/tenant.js';
import { priceItems } from '../services/priceItems.js';
import StoreContent from '../models/StoreContent.js';
import { publicWebsite } from '../services/website.js';

const router = Router();
const productFields = 'personalization returnRule name category description basePrice images variants.color variants.colorHex variants.images variants.sizes.size variants.sizes.price variants.sizes.stock';
router.param('slug', async (req, res, next, slug) => {
  if (!STORE_SLUG_PATTERN.test(slug) || RESERVED_STORE_SLUGS.has(slug)) throw fail(404, 'Store not found');
  const service=/^\/[a-z0-9-]+\/(?:confirm-payment\/|account\/orders(?:\/|$)|orders\/[a-f0-9]{24}\/returns(?:\/|$)|recovery$)/.test(req.path);
  req.store = await Store.findOne({ slug, ...(service?{}:{isActive:true}) }).select('name slug logo ownerId whatsapp isActive');
  if (!req.store || (req.mappedStore && !req.store._id.equals(req.mappedStore))) throw fail(404, 'Store not found');
  next();
});

router.get('/:slug/announcements',notices('customers'));
router.use('/:slug/confirm-payment',confirmations);
router.delete('/:slug/recovery',protect,unsubscribe);
router.use('/:slug/premium',shop);
router.use('/:slug/orders/:orderId/returns',casesFor('guest'));
router.use('/:slug/products/:productId/designs',designs);
router.use('/:slug/account/orders/:orderId/items/:lineId/design',jobs(false));
router.use('/:slug/account', account);

router.get('/:slug', async (req, res) => {
  const { id, name, slug, logo } = req.store;
  const products = await Product.find({ storeId: id, hidden:{$ne:true} }).select(productFields).sort({ createdAt: -1 });
  const active=products.some(p=>p.personalization)&&(await planFor(req.store.ownerId)).features.personalizedProducts;
  res.json({store:{id,name,slug,logo},products:products.map(p=>publicProduct(p,active))});
});

router.get('/:slug/website', async (req, res) => {
  const [record, entitlement] = await Promise.all([
    StoreContent.findOne({ storeId: req.store._id }).select('published -_id').lean(),
    planFor(req.store.ownerId),
  ]);
  const { tier: plan, features } = entitlement;
  // A mapped origin already passed the store, plan and DNS checks in storefrontOrigin.
  const customDomain = !req.mappedStore && await connectedHost(req.store, entitlement);
  res.set('Cache-Control', 'no-store').json({
    ...publicWebsite(record?.published, plan),
    ...(customDomain && { customDomain }),
    ...(features.premiumTools && {identity:await branding(req.store.id),ratings:await ratings(req.store._id)}),
    features: { ...(features.premiumTools && {premiumTools:true,personalizedProducts:!!features.personalizedProducts,online:await method(req.store.id, req.store.ownerId)}), whatsappOrdering: features.whatsappOrdering && !!whatsappNumber(req.store.whatsapp) },
  });
});

router.get('/:slug/products/:id', async (req, res) => {
  const product = await Product.findOne({ hidden:{$ne:true}, _id: req.params.id, storeId: req.store._id }).select(productFields);
  if (!product) throw fail(404, 'Product not found');
  res.json(publicProduct(product,product.personalization&&(await planFor(req.store.ownerId)).features.personalizedProducts));
});

async function whatsappDestination(store) {
  const number = whatsappNumber(store.whatsapp);
  if (!number) return null;
  const { features } = await planFor(store.ownerId);
  return features.whatsappOrdering ? number : null;
}
router.get('/:slug/whatsapp', async (req, res) => {
  res.set('Cache-Control','no-store').json({ eligible: !!await whatsappDestination(req.store) });
});
router.post('/:slug/whatsapp', async (req, res) => {
  const number = await whatsappDestination(req.store);
  if (!number) throw fail(403, 'WhatsApp ordering is unavailable for this store');
  if(req.body?.items?.some?.(line=>line?.designId))throw fail(400,'Place your personalized order before sharing it.');
  const lines = await priceItems(combineLines(req.body?.items), req.store._id, { checkStock: true });
  let cents = 0;
  const message = lines.map(line => {
    const unit = Math.round(line.price * 100);
    const sum = unit * line.quantity;
    cents += sum;
    return [line.name, line.color, line.size].filter(Boolean).join(' / ') +
      ` × ${line.quantity} @ ₹${(unit / 100).toFixed(2)} = ₹${(sum / 100).toFixed(2)}`;
  });
  if (!Number.isSafeInteger(cents)) throw fail(400, 'Invalid total');
  const url = new URL('https://wa.me/' + number);
  url.searchParams.set('text', [req.store.name, ...message, 'Total: ₹' + (cents / 100).toFixed(2)].join('\n'));
  res.json({ url: url.href });
});

router.post('/:slug/checkout/quote', optionalAuth, async (req, res) => {
  const lines = combineLines(req.body?.items);
  const {returnTerms, ...quote}=await priced(req,lines);
  res.set('Cache-Control','no-store').json({...quote, ...(returnTerms.policy && {returns:returnTerms.policy, windows:returnTerms.lines.map(({returns,exchanges})=>({returns,exchanges}))})});
});

// A guest receipt grants access only to shipment updates. Never accept an order number alone.
router.post('/:slug/orders/:id/tracking', async (req, res) => {
  const key = req.body?.key;
  if (!/^[a-f0-9]{24}$/.test(req.params.id) || typeof key !== 'string' || !/^[a-f0-9]{48}$/.test(key))
    throw fail(404, 'Tracking unavailable');
  const order = await Order.findOne({
    _id: req.params.id, storeId: req.store._id, checkoutType: 'guest', userId: null, guestTrackingKey: key,
  }).select('status shipping statusHistory.status statusHistory.changedAt createdAt updatedAt').lean();
  if (!order) throw fail(404, 'Tracking unavailable');
  const { status, shipping, statusHistory, createdAt, updatedAt } = order;
  res.set('Cache-Control', 'private, no-store').json({ status, shipping, history: statusHistory, createdAt, updatedAt });
});

router.post('/:slug/orders', optionalAuth, async (req, res) => serial(req.store.id,async()=>{
  const { requestId, items, delivery, quoteId } = req.body || {};
  if (typeof requestId !== 'string' || !/^[a-z0-9_-]{16,100}$/i.test(requestId)) throw fail(400, 'Invalid checkout request ID');
  const lines = combineLines(items);
  if(lines.some(l=>l.designId)&&typeof quoteId!=='string')throw fail(400,'Review your personalized order before checkout.');
  const viaWhatsApp = req.body.viaWhatsApp === true;
  const number = viaWhatsApp && await whatsappDestination(req.store);
  const key = { storeId: req.store._id, checkoutRequestId: requestId };
  const findExisting = () => Order.findOne(key).select('items discount paymentMethod totalAmount status +requestHash +guestTrackingKey');
  await Order.init();
  let order = await findExisting();
  if(order&&order.paymentMethod!=='cod')throw fail(409,'Payment already confirmed');
  let created = false;
  if (!order && viaWhatsApp && !number) throw fail(403, 'WhatsApp ordering is unavailable. Use regular checkout instead.');
  if (viaWhatsApp || !order || !matchesLegacyRequest(delivery, lines, order.requestHash)) {
    const fields = {...checkoutFields(delivery, lines, req.user?._id ?? null, viaWhatsApp),...guestProof(req.body,req.user)};
    if(req.body.coupon)fields.requestHash=hash([fields.requestHash,req.body.coupon])
    if (!order) {
      const claim=hash(['cod',requestId,fields.requestHash])
      const quote=await priced(req,lines,claim,new Date(Date.now()+120000))
      if (quoteId !== undefined && quoteId !== quote.quoteId) {
        throw fail(409, 'Your cart changed. Review the updated summary before placing the order.');
      }
      try {
        ({order,created}=await persistOrder({ ...key, ...fields, returnTerms:quote.returnTerms, discount:quote.discount, firstDiscount:quote.first||undefined, items: quote.items, totalAmount: quote.totalAmount,
          paymentMethod: 'cod', status: 'pending', statusHistory: [{ status: 'pending' }] },quote.couponId,claim));
      } catch (err) {
        if(err.code===11000)order=await findExisting()
        if(!order||order.requestHash!==fields.requestHash){
          await settleCoupon(req.store._id,quote.couponId,claim,false)
          if(err.code===11000)throw fail(409,'Order or first purchase discount already used')
          throw err
        }
      }

    }
    if (order.requestHash !== fields.requestHash) throw fail(409, 'This checkout request was already used for a different order');
  }
  if (created) await completed(req.store.id,req.user?._id,order);
  res.set('Cache-Control', 'no-store').status(created ? 201 : 200).json({
    orderId: order.id, discount:order.discount, totalAmount: order.totalAmount, paymentMethod: 'cod',
    ...(quoteId !== undefined && {
      status: order.status,
      ...(number && { whatsappNumber: number }),
      ...(order.guestTrackingKey && { guestTrackingKey: order.guestTrackingKey }),
      // A retried checkout must show the purchased prices, even after a catalog change.
      items: order.items.map(({ productId, color, size, quantity, name, image, price, lineAmount, designId }) =>
        ({ productId, color, size, quantity, name, image, price, lineAmount,...(designId&&{personalized:true}) })),
    }),
  });
}));
router.use((req, res) => res.status(404).json({ error: 'Store route not found' }));
export default router;
