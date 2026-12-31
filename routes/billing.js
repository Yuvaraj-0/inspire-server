import {billingConfig,billingProvider,ready} from '../services/platformBilling.js';
import {incident,subscriptionEvent,refundEvent} from '../platform/ledger.js';
import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { plans } from '../config/plans.js';
import { catalog, providerFor } from '../models/BillingCatalog.js';
import { choicesFor } from '../services/website.js';
import Product from '../models/Product.js';
import Store from '../models/Store.js';
import { protect } from '../middleware/auth.js';
import { developmentPlansEnabled, fail, getMyStore, planFor } from '../middleware/tenant.js';
import { pendingUpgrade, startSubscription, syncWebhook, whatsappNumber } from '../services/billing.js';

const events = new Set(['activated','charged','halted','cancelled','completed','authenticated','paused','resumed','pending']
  .map(name => 'subscription.' + name));

export async function billingWebhook(req, res) {
  const {webhook:secret,account,mode}=billingConfig();
  if (!secret) throw fail(503, 'Billing webhook is not configured');
  const signature = req.get('x-razorpay-signature');
  if (!Buffer.isBuffer(req.body) || !/^[a-f0-9]{64}$/i.test(signature || '') ||
      !timingSafeEqual(createHmac('sha256', secret).update(req.body).digest(), Buffer.from(signature, 'hex'))) {
    throw fail(400, 'Invalid webhook signature');
  }
  let event;
  try { event = JSON.parse(req.body); } catch { throw fail(400, 'Invalid webhook JSON'); }
  if(account&&event?.account_id!==account)throw fail(403,'Unexpected billing account');
  if(event?.event==='refund.processed')await refundEvent(event,mode,billingProvider());
  if (events.has(event?.event)) {
    const entity = event.payload?.subscription?.entity;
    if (!entity || typeof entity.id !== 'string' || !entity.id || typeof entity.plan_id !== 'string') throw fail(400, 'Invalid subscription event');
    try{
      await syncWebhook(entity);
      await subscriptionEvent(event,mode,billingProvider());
    }catch(err){await incident('subscription:'+entity.id,'subscription-sync',entity.id);throw err}
  }
  res.json({ received: true });
}

const router = Router();
// Only public offers are anonymous. Never serialize the admin or provider record.
router.get('/plans', async (_req, res) => {
  const { items } = await catalog();
  const offers = items.filter(item => item.listed).map(({ id, name, tier, price, productLimit }) => ({
    id, name, tier, price, productLimit, templateCount: choicesFor(tier).length,
  }));
  res.set('Cache-Control', 'no-store').json({ plans: offers });
});

router.use(protect, getMyStore);
const managedMessage = 'Your plan is managed by the platform. Contact support to change it.';
router.post('/development-plan', async (req, res) => {
  if (!developmentPlansEnabled()) throw fail(404, 'Billing route not found');
  const plan = req.body?.plan;
  if (!(await catalog()).items.some(p => p.id === plan && p.listed) || Object.keys(req.body).length !== 1 || Object.keys(req.query).length) {
    throw fail(400, 'Choose a listed plan');
  }
  const result = await Store.updateOne(
    { _id: req.store._id, ownerId: req.user._id, manualPlan: null },
    { $set: { developmentPlan: plan } },
  );
  if (!result.matchedCount) throw fail(409, managedMessage);
  res.json({ plan });
});
router.get('/me', async (req, res) => {
  const list = await catalog();
  const [state, productCount] = await Promise.all([planFor(req.user._id, list), Product.countDocuments({ storeId: req.store._id })]);
  const selfService = state.status !== 'manual';
  const checkout = selfService && ready();
  const billingMode = billingConfig().mode;
  const pending = pendingUpgrade(state.status);
  const offers = list.items.filter(p => p.listed || p.id === state.plan || (pending && p.id === state.requestedTier))
    .map(p => {
      const resume = pending && p.id === state.requestedTier;
      return { id: p.id, name: p.name, tier: p.tier, productLimit: p.productLimit, features: plans[p.tier].features,
        price: resume ? state.subscriptionPrice : p.price,
        checkout: checkout && (resume || !!(p.listed && providerFor(p, billingMode))) };
    });
  res.set('Cache-Control','no-store').json({ ...state, billingMode, plans: offers, revision: list.revision,
    basicCheckout: offers.find(p => p.id === 'basic').checkout,
    premiumCheckout: offers.find(p => p.id === 'premium').checkout,
    developmentSwitching: selfService && developmentPlansEnabled(), productCount, pending: pendingUpgrade(state.status),
    whatsappConfigured: !!whatsappNumber(req.store.whatsapp) });
});
router.post(['/subscribe','/subscribe/premium','/subscribe/:id/:revision'], async (req, res) => {
  if (developmentPlansEnabled()) throw fail(409, 'Use the development plan selector');
  if (Object.keys(req.body || {}).length || Object.keys(req.query).length) throw fail(400, 'No billing parameters are accepted');
  if (await Store.exists({ _id: req.store._id, manualPlan: { $exists: true } })) throw fail(409, managedMessage);
  res.json(await startSubscription(req.user._id, req.params.id || (req.path.endsWith('/premium')?'premium':'basic'), req.params.revision));
});
export default router;
