import { createECDH, ECDH } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { sendNotification } from 'web-push';
import SellerPush from '../models/SellerPush.js';
import Store from '../models/Store.js';
import User from '../models/User.js';

const developmentFile = new URL('../.env.webpush.local', import.meta.url);
let developmentKeys;

export function pushConfig() {
  let env = process.env;
  if (env.NODE_ENV === 'development' && env.DOTENV_CONFIG_PATH !== '/dev/null' && !env.RENDER && !env.VAPID_PRIVATE_KEY && !env.VAPID_PUBLIC_KEY) {
    developmentKeys ??= existsSync(developmentFile) ? parse(readFileSync(developmentFile)) : {};
    env = developmentKeys;
  }
  const { VAPID_SUBJECT: subject, VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = env;
  if (!subject || !publicKey || !privateKey || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/i.test(subject)) return null;
  try {
    const key = createECDH('prime256v1');
    key.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (key.getPublicKey().toString('base64url') !== publicKey) return null;
    return { subject, publicKey, privateKey };
  } catch { return null; }
}

// Push destinations are browser-generated capabilities. Never let a seller
// turn this endpoint into a generic HTTP client or include credentials.
export function validSubscription({ endpoint, keys } = {}) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048 ||
      !/^https:\/\/(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)+push\.apple\.com|(?:[a-z0-9-]+\.)+push\.services\.mozilla\.com)\/[^\s#\\]+$/.test(endpoint) ||
      typeof keys?.auth !== 'string' || !/^[a-zA-Z0-9_-]{22}$/.test(keys.auth) ||
      typeof keys.p256dh !== 'string' || !/^[a-zA-Z0-9_-]{87}$/.test(keys.p256dh)) return false;
  try {
    const point = Buffer.from(keys.p256dh, 'base64url');
    return point[0] === 4 && ECDH.convertKey(point, 'prime256v1').equals(point);
  } catch { return false; }
}

// An injectable transport keeps tests off the network. The seller inbox remains
// authoritative if the push service or a device is temporarily unreachable.
export const pushTransport = { send: sendNotification };
export async function pushNewOrder(order) {
  const vapidDetails = pushConfig();
  if (!vapidDetails) return;
  const devices = await SellerPush.find({ storeId: order.storeId, expiresAt: { $gt: new Date() } }).lean();
  if (!devices.length) return;
  const store = await Store.findOne({ _id: order.storeId, isActive: true }).select('ownerId');
  if (!store) return;
  const owner = await User.findById(store.ownerId).select('suspended sessionVersion');
  if (!owner || owner.suspended) return;
  const test = Boolean(order.testPayment || ['simulation', 'razorpay_test'].includes(order.paymentMethod));
  await Promise.all(devices.map(async device => {
    if (!owner._id.equals(device.ownerId) || owner.sessionVersion !== device.version || !validSubscription(device)) return;
    try {
      await pushTransport.send({ endpoint: device.endpoint, keys: device.keys },
        JSON.stringify({ device: device.device, order: String(order._id), test }),
        { vapidDetails, TTL: 3600, urgency: 'high', timeout: 8000 });
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) {
        await SellerPush.deleteOne({ _id: device._id, updatedAt: device.updatedAt });
      } else {
        console.warn('Seller push delivery unavailable');
      }
    }
  }));
}
