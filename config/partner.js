// Independent of platform subscriptions and the legacy merchant test map.
export function partnerConfig(e = process.env) {
  const mode = e.RAZORPAY_PARTNER_MODE || 'off';
  if (mode === 'off') return null;
  const clientId = e.RAZORPAY_PARTNER_CLIENT_ID;
  const secret = e.RAZORPAY_PARTNER_CLIENT_SECRET;
  const webhook = e.RAZORPAY_PARTNER_WEBHOOK_SECRET;
  const key = e.RAZORPAY_PARTNER_TOKEN_KEY;
  const site = e.PUBLIC_STOREFRONT_URL || e.CLIENT_BASE_URL;
  const api = e.API_ORIGIN;
  const validOrigin = value => {
    try {
      const url = new URL(value);
      return value === url.origin && (url.protocol === 'https:' ||
        (mode === 'test' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
    } catch { return false; }
  };
  if (!['test', 'live'].includes(mode) || (mode === 'live') !== (e.NODE_ENV === 'production') ||
      !clientId?.trim() || !secret?.trim() || !webhook?.trim() || !validOrigin(site) || !validOrigin(api) ||
      !/^[A-Za-z0-9+/]{43}=$/.test(key || '') || new Set([secret, webhook, key]).size !== 3 ||
      [e.JWT_SECRET, e.PLATFORM_MFA_KEY, e.RAZOR_KEY_SECRET, e.RAZOR_LIVE_SECRET,
        e.RAZOR_WEBHOOK_SECRET, e.RAZOR_LIVE_WEBHOOK_SECRET].some(x => [secret, webhook, key].includes(x))) {
    throw Error('Unsafe or missing Razorpay Partner configuration');
  }
  return {
    mode, clientId, secret, webhook, key: Buffer.from(key, 'base64'),
    checkout: mode === 'test' || e.RAZORPAY_PARTNER_LIVE_APPROVED === 'true',
    // The test exception is opt-in, scoped by immutable store ID, and never applies to live grants.
    testStore: mode === 'test' && /^[a-f0-9]{24}$/.test(e.RAZORPAY_PARTNER_TEST_STORE_ID || '')
      ? e.RAZORPAY_PARTNER_TEST_STORE_ID : null,
    requireGateway: e.RAZORPAY_PARTNER_REQUIRE_GATEWAY === 'true',
    redirect: api + '/api/merchant/razorpay/callback', dashboard: site + '/dashboard/payments',
  };
}
