import { writeFileSync } from 'node:fs';
import { generateVAPIDKeys } from 'web-push';

const { publicKey, privateKey } = generateVAPIDKeys();
const file = new URL('../.env.webpush.local', import.meta.url);
try {
  writeFileSync(file, [
    'VAPID_SUBJECT=mailto:yuvaraj012ls@gmail.com',
    'VAPID_PUBLIC_KEY=' + publicKey,
    'VAPID_PRIVATE_KEY=' + privateKey,
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
  console.log('Created private development keys in .env.webpush.local');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Existing .env.webpush.local kept unchanged');
}
