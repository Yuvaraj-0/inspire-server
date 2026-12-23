// Loaded only by npm run preview:local. Keep the preview separate from production.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'dotenv';

if (['production', 'staging'].includes(process.env.NODE_ENV) || process.env.RENDER || process.env.VERCEL) {
  throw new Error('The local preview cannot run on a hosted service');
}

const keyFile = '.env.preview.local';
if (!existsSync(keyFile)) {
  writeFileSync(keyFile, 'JWT_SECRET=' + randomBytes(48).toString('hex') + '\n', {
    flag: 'wx', mode: 0o600,
  });
}
const { JWT_SECRET, PLATFORM_MFA_KEY } = parse(readFileSync(keyFile));
if (!PLATFORM_MFA_KEY && !process.env.PLATFORM_MFA_KEY) {
  appendFileSync(keyFile, '\nPLATFORM_MFA_KEY=' + randomBytes(48).toString('hex') + '\n', { mode: 0o600 });
}
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('Invalid signing key in ' + keyFile);

Object.assign(process.env, {
  NODE_ENV: 'development',
  LOCAL_OWNER_PASSWORD_ONLY: 'true',
  LOCAL_PREVIEW_LOGIN: process.env.LOCAL_PREVIEW_LOGIN === 'false' ? 'false' : 'true',
  BIND_HOST: '127.0.0.1',
  DEV_PLAN_SWITCHING: 'true',
  MONGODB_URI: 'mongodb://127.0.0.1:27288/inspire_preview',
  PORT: '3001',
  CLIENT_BASE_URL: 'http://localhost:8080',
  DOTENV_CONFIG_PATH: keyFile,
  JWT_SECRET,
  PLATFORM_MFA_KEY:parse(readFileSync(keyFile)).PLATFORM_MFA_KEY||process.env.PLATFORM_MFA_KEY||'',
});

await import('./preview-images.mjs');

// Never load the main database, payment or session settings into this preview.
const settings = existsSync('.env') ? parse(readFileSync('.env')) : {};
for (const name of [
  'SELLER_SUPPORT_EMAIL', 'SELLER_SUPPORT_PHONE', 'SELLER_SUPPORT_WHATSAPP', 'SELLER_SUPPORT_WHATSAPP_USERNAME',
]) {
  if (settings[name]) process.env[name] = settings[name];
}
