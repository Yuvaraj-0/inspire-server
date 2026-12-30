import { planFor } from '../middleware/tenant.js';
import { paymentGuide } from '../premium/payments.js';
import { topicsFor } from '../services/sellerGuide.js';

// Built-in payment instructions only. The seller router resolves the owner and store.
export async function getGuide(req, res) {
  const { tier, planName } = await planFor(req.user._id);
  const topics = tier === 'premium' ? topicsFor({
    store: req.store, tier, ...await paymentGuide(req.store.id, req.user._id),
  }).filter(t => t.id === 'payments').map(t => ({ ...t, screenshot: t.id })) : [];
  res.set('Cache-Control', 'private, no-store').json({ tier, planName, topics, ai: false });
}
