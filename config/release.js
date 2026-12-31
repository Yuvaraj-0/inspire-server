import { partnerConfig } from './partner.js';

export function whatsappConfigured(e) {
  return !!e.TWILIO_AUTH_TOKEN?.trim() && /^AC[a-f0-9]{32}$/i.test(e.TWILIO_ACCOUNT_SID) &&
    /^HX[a-f0-9]{32}$/i.test(e.TWILIO_CONTENT_SID) && /^\+[1-9]\d{7,14}$/.test(e.TWILIO_WHATSAPP_FROM);
}

// Applied when starting a hosted API. Test suites import app without starting a host.
export function validateHost(e = process.env) {
  partnerConfig(e);
  if (!['production', 'staging'].includes(e.NODE_ENV)) return;
  const required = [
    'MONGODB_URI',
    'JWT_SECRET',
    'CLIENT_BASE_URL',
    'PLATFORM_MFA_KEY',
    'EXPECTED_DATABASE',
    'API_ORIGIN',
  ];
  const reject = (name) => {
    throw Error('Unsafe or missing configuration for ' + name);
  };
  if (e.IMAGE_STORAGE === 'local') reject('IMAGE_STORAGE');
  for (const name of required) if (!e[name]) reject(name);
  const origins = ['CLIENT_BASE_URL', 'API_ORIGIN'];
  if (e.PUBLIC_STOREFRONT_URL) origins.push('PUBLIC_STOREFRONT_URL');
  for (const name of origins) {
    let url;
    try {
      url = new URL(e[name]);
    } catch {
      reject(name);
    }
    if (
      url.origin !== e[name] ||
      url.protocol !== 'https:' ||
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      reject(name);
  }
  for (const name of ['JWT_SECRET', 'PLATFORM_MFA_KEY'])
    if (e[name].length < 32 || /example|changeme|fixture/i.test(e[name])) reject(name);
  if (e.JWT_SECRET === e.PLATFORM_MFA_KEY) reject('PLATFORM_MFA_KEY');
  if (e.STAGING_OWNER_PASSWORD_ONLY === 'true' &&
      (e.NODE_ENV !== 'staging' || e.EXPECTED_DATABASE !== 'inspire_staging')) {
    reject('STAGING_OWNER_PASSWORD_ONLY');
  }
  if (
    e.DEV_PLAN_SWITCHING === 'true' ||
    e.LOCAL_PREVIEW_LOGIN === 'true' ||
    e.LOCAL_OWNER_PASSWORD_ONLY === 'true' ||
    e.FIXTURE_STATE ||
    (e.NODE_ENV === 'production' && /^(platform_test_|inspire_preview|release_|test$)/i.test(e.EXPECTED_DATABASE))
  )
    reject('development flags');
  if (
    e.NODE_ENV === 'production' &&
    (e.STORE_TEST_MERCHANTS || e.RAZOR_TEST_API_KEY || e.BILLING_MODE === 'sandbox')
  )
    reject('sandbox checkout');
  if (e.BILLING_MODE && !['off', 'live', 'sandbox'].includes(e.BILLING_MODE)) reject('BILLING_MODE');
  if (e.RAZOR_TEST_API_KEY && !e.RAZOR_TEST_API_KEY.startsWith('rzp_test_')) reject('RAZOR_TEST_API_KEY');
  if (e.STORE_LIVE_MERCHANTS) reject('static live merchant keys are disabled');
  if (e.BILLING_MODE === 'live') {
    if (
      e.NODE_ENV !== 'production' ||
      /^inspire_staging$/i.test(e.EXPECTED_DATABASE) ||
      !/^rzp_live_[a-zA-Z0-9]+$/.test(e.RAZOR_LIVE_KEY_ID || '') ||
      !e.RAZOR_LIVE_SECRET?.trim() ||
      !e.RAZOR_LIVE_WEBHOOK_SECRET?.trim() ||
      e.RAZOR_LIVE_SECRET === e.RAZOR_LIVE_WEBHOOK_SECRET ||
      !/^(?:acc_)?[A-Za-z0-9]{8,40}$/.test(e.RAZOR_LIVE_ACCOUNT || '') ||
      !/^plan_[A-Za-z0-9]+$/.test(e.RAZOR_BASIC_PLAN_ID || '') ||
      !/^plan_[A-Za-z0-9]+$/.test(e.RAZOR_PREMIUM_PLAN_ID || '') ||
      e.RAZOR_PREMIUM_PLAN_ID === e.RAZOR_BASIC_PLAN_ID
    )
      reject('BILLING_MODE');
  }
  if (e.GOOGLE_OAUTH_CLIENT_ID || e.GOOGLE_OAUTH_CLIENT_SECRET) {
    if (
      !e.GOOGLE_OAUTH_CLIENT_ID ||
      !e.GOOGLE_OAUTH_CLIENT_SECRET ||
      e.GOOGLE_CALLBACK_URL !== e.API_ORIGIN + '/auth/google/callback'
    )
      reject('GOOGLE_CALLBACK_URL');
  }
  if (e.EMAIL_ENABLED === 'true' && (!e.RESEND_API_KEY || !e.EMAIL_FROM)) reject('EMAIL_ENABLED');
  if (e.RECOVERY_EMAIL_ENABLED === 'true' && e.EMAIL_ENABLED !== 'true') reject('RECOVERY_EMAIL_ENABLED');
  if (e.MARKETING_EMAIL_ENABLED === 'true' && e.EMAIL_ENABLED !== 'true') reject('MARKETING_EMAIL_ENABLED');
  if (e.WHATSAPP_MARKETING_ENABLED === 'true' && !whatsappConfigured(e)) reject('WHATSAPP_MARKETING_ENABLED');
  if (e.AI_ENABLED === 'true' && (!e.OPENAI_API_KEY || !e.OPENAI_MODEL)) reject('AI_ENABLED');
  if (e.BIND_HOST && !['127.0.0.1', '0.0.0.0'].includes(e.BIND_HOST)) reject('BIND_HOST');
}
