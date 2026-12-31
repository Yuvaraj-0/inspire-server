import Razorpay from 'razorpay';
import { getRazorpay } from '../routes/checkout.js';
import { fail } from '../middleware/tenant.js';
export function billingConfig() {
  const e = process.env,
    live = e.NODE_ENV === 'production' && e.BILLING_MODE === 'live';
  if (live)
    return {
      mode: 'live',
      key: e.RAZOR_LIVE_KEY_ID,
      secret: e.RAZOR_LIVE_SECRET,
      webhook: e.RAZOR_LIVE_WEBHOOK_SECRET,
      // The dashboard's copy-MID action can omit the webhook account prefix.
      account: e.RAZOR_LIVE_ACCOUNT?.trim() ? 'acc_' + e.RAZOR_LIVE_ACCOUNT.trim().replace(/^acc_/, '') : undefined,
    };
  if (e.NODE_ENV === 'production' || e.BILLING_MODE === 'off') return { mode: 'off' };
  return {
    mode: 'sandbox',
    key: e.RAZOR_TEST_API_KEY,
    secret: e.RAZOR_KEY_SECRET,
    webhook: e.RAZOR_WEBHOOK_SECRET,
  };
}
export function ready() {
  const c = billingConfig();
  return !!(
    c.key?.startsWith(c.mode === 'live' ? 'rzp_live_' : 'rzp_test_') &&
    c.secret &&
    c.webhook &&
    (c.mode !== 'live' || c.account)
  );
}
let liveClient;
export function billingProvider() {
  const c = billingConfig();
  if (!ready()) throw fail(503, 'Subscription provider is unavailable');
  return c.mode === 'live'
    ? (liveClient ??= new Razorpay({ key_id: c.key, key_secret: c.secret }))
    : getRazorpay();
}
