import { termsAtCheckout } from '../services/returnTerms.js';
import {serial,persistOrder} from '../services/inventory.js';
import { Router } from 'express';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { priceItems } from '../services/priceItems.js';
import CheckoutIntent from '../models/CheckoutIntent.js';
import { legacyStore, fail } from '../middleware/tenant.js';

import Cart from '../models/Cart.js';
import { protect } from '../middleware/auth.js';

const router = Router();

// Lazy Razorpay init — so server can start even if keys are not yet set
const sandboxReady = () => process.env.NODE_ENV !== 'production' && process.env.RAZOR_TEST_API_KEY?.startsWith('rzp_test_') && !!process.env.RAZOR_KEY_SECRET;
let razorpay = null;
export function getRazorpay() {
  if (!sandboxReady()) throw fail(503, 'Online checkout is unavailable');
  if (!razorpay) {
    const key_id = process.env.RAZOR_TEST_API_KEY;
    const key_secret = process.env.RAZOR_KEY_SECRET;
    razorpay = new Razorpay({ key_id, key_secret });
  }
  return razorpay;
}

// GET /checkout/key — return Razorpay key to frontend
router.get('/checkout/key', (req, res) => {
  res.json({ key: sandboxReady() ? process.env.RAZOR_TEST_API_KEY : '' });
});

router.post('/checkout', protect, legacyStore, async (req, res) => {
  if (!sandboxReady()) throw fail(503,'Online checkout is unavailable');
  const address = req.body?.addressDetails;
  if (address !== undefined) {
    const allowed = ['name', 'address', 'city', 'pincode', 'landmark', 'phone1', 'phone2'];
    const phone = value => typeof value === 'string' && /^[+0-9 ()-]{7,32}$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, ''));
    if (!address || typeof address !== 'object' || Array.isArray(address) ||
        Object.entries(address).some(([key, value]) => !allowed.includes(key) || typeof value !== 'string' || value.length > (key === 'address' ? 1000 : 120)) ||
        !['name', 'address', 'city', 'pincode'].every(key => address[key]?.trim()) ||
        !phone(address.phone1) || (address.phone2 && !phone(address.phone2))) throw fail(400, 'Invalid delivery details');
  }
  const terms=[];
  const items = await priceItems(req.body?.items, req.store._id,{checkStock:true,terms});
  const amount = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw fail(400, 'Invalid order amount');
  const intent = new CheckoutIntent({
    returnTerms: await termsAtCheckout(req.store._id,terms),
    storeId: req.store._id, userId: req.user._id, items, totalAmount: amount / 100, address: req.body.addressDetails,
  });
  await intent.validate();
  const order = await getRazorpay().orders.create({ amount, currency: 'INR', receipt: intent.id });
  intent.razorpayOrderId = order.id;
  await intent.save();
  res.json({ id: order.id, amount: order.amount, currency: order.currency });
});

router.post('/verify-payment', protect, legacyStore, async (req, res) => {
  if (!sandboxReady()) throw fail(503,'Online checkout is unavailable');
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  const expected = crypto.createHmac('sha256', process.env.RAZOR_KEY_SECRET)
    .update(razorpay_order_id + '|' + razorpay_payment_id).digest();
  if (typeof razorpay_order_id !== 'string' || typeof razorpay_payment_id !== 'string'
      || typeof razorpay_signature !== 'string' || !/^[a-f0-9]{64}$/.test(razorpay_signature)
      || !crypto.timingSafeEqual(expected, Buffer.from(razorpay_signature, 'hex'))) {
    throw fail(400, 'Payment verification failed');
  }
  const scope = { userId: req.user._id, storeId: req.store._id, razorpayOrderId: razorpay_order_id };
  const intent = await CheckoutIntent.findOne(scope).select('+returnTerms');
  if (!intent) throw fail(404, 'Checkout not found');
  // A retry uses the same MongoDB ID and immutable purchase snapshot.
  {
    const charge=await getRazorpay().payments.fetch(razorpay_payment_id);
    if(charge?.id!==razorpay_payment_id||charge.order_id!==razorpay_order_id||charge.status!=='captured'||charge.currency!=='INR'||Number(charge.amount)!==Math.round(intent.totalAmount*100))throw fail(409,'Payment is not captured');
  }
  const result = await serial(scope.storeId,()=>persistOrder({ _id:intent._id,...scope,returnTerms:intent.returnTerms,items:intent.items,totalAmount:intent.totalAmount,address:intent.address,
      status:'paid',paymentStatus:'paid',testPayment:true,paymentMethod:'razorpay',statusHistory:[{status:'paid'}],paymentId:razorpay_payment_id }));
  if (result.created) await Cart.findOneAndUpdate({ userId: req.user._id }, { items: [] });
  res.json({ success: true, order: result.order });
});

export default router;
