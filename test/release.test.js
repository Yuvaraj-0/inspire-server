import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateHost } from '../config/release.js';
const config = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb://localhost/shop',
  EXPECTED_DATABASE: 'shop',
  JWT_SECRET: randomUUID(),
  PLATFORM_MFA_KEY: randomUUID(),
  CLIENT_BASE_URL: 'https://shop.example.org',
  API_ORIGIN: 'https://api.example.org',
};
test('hosted settings reject mixed environments, mock providers and missing secrets', () => {
  assert.doesNotThrow(() => validateHost(config));
  for (const patch of [
    { JWT_SECRET: 'short' },
    { PLATFORM_MFA_KEY: config.JWT_SECRET },
    { DEV_PLAN_SWITCHING: 'true' },
    { LOCAL_OWNER_PASSWORD_ONLY: 'true' },
    { LOCAL_PREVIEW_LOGIN: 'true' },
    { NODE_ENV: 'staging', LOCAL_PREVIEW_LOGIN: 'true' },
    { NODE_ENV: 'staging', LOCAL_OWNER_PASSWORD_ONLY: 'true' },
    { STAGING_OWNER_PASSWORD_ONLY: 'true', EXPECTED_DATABASE: 'inspire_staging' },
    { NODE_ENV: 'staging', STAGING_OWNER_PASSWORD_ONLY: 'true', EXPECTED_DATABASE: 'shop' },
    { CLIENT_BASE_URL: 'http://localhost:8080' },
    { GOOGLE_OAUTH_CLIENT_ID: 'id' },
    { STORE_TEST_MERCHANTS: '{}' },
    { BILLING_MODE: 'live' },
    { EMAIL_ENABLED: 'true' },
    { RECOVERY_EMAIL_ENABLED: 'true' },
    { MARKETING_EMAIL_ENABLED: 'true' },
    { WHATSAPP_MARKETING_ENABLED: 'true' },
    { AI_ENABLED: 'true' },
    { EXPECTED_DATABASE: 'inspire_preview' },
  ])
    assert.throws(() => validateHost({ ...config, ...patch }));
  assert.doesNotThrow(() => validateHost({ ...config, NODE_ENV: 'staging', BILLING_MODE: 'sandbox' }));
  assert.doesNotThrow(() => validateHost({
    ...config, NODE_ENV: 'staging', STAGING_OWNER_PASSWORD_ONLY: 'true', EXPECTED_DATABASE: 'inspire_staging',
  }));
});
