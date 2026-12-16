import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { fail } from '../middleware/tenant.js';
import User from '../models/User.js';
const digest = (value) => createHash('sha256').update(value).digest('hex');
export const canMail = () =>
  !!(
    process.env.RESEND_API_KEY &&
    process.env.EMAIL_FROM &&
    process.env.EMAIL_ENABLED === 'true' &&
    process.env.CLIENT_BASE_URL?.startsWith('https://')
  );
export async function mail(to, subject, text, key, unsubscribe) {
  if (!canMail()) throw fail(503, 'Email is not configured');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text,
      ...(unsubscribe && { headers: {
        'List-Unsubscribe': '<' + unsubscribe + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      } }),
    }),
  });
  if (!r.ok) throw fail(503, 'Mail delivery is temporarily unavailable');
}
export async function sendChallenge(user, purpose, storefront = false) {
  if (!canMail()) throw fail(503, 'Email is not configured');
  if (!user || user.suspended || user.platformRole || !user.password) return;
  const token = randomBytes(32).toString('hex');
  const accountChallenge = digest(purpose + token);
  const updated = await User.updateOne(
    { _id: user._id, platformRole: { $exists: false }, suspended: { $ne: true } },
    { $set: { accountChallenge, challengeUntil: new Date(Date.now() + 900000) } },
  );
  if (updated.modifiedCount)
    await mail(
      user.email,
      purpose === 'verify' ? 'Verify your Inspire email' : 'Reset your Inspire password',
      'Open this link within 15 minutes. If you did not request it, ignore this email.\n' +
        (storefront && process.env.PUBLIC_STOREFRONT_URL || process.env.CLIENT_BASE_URL) +
        '/account-access#' +
        purpose +
        '=' +
        token,
      accountChallenge,
    );
}
export async function redeem({ purpose, token, password }) {
  if (!['reset', 'verify'].includes(purpose) || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))
    throw fail(400, 'Invalid challenge');
  const query = {
    accountChallenge: digest(purpose + token),
    challengeUntil: { $gt: new Date() },
    suspended: { $ne: true },
    platformRole: { $exists: false },
  };
  const patch = { $unset: { accountChallenge: 1, challengeUntil: 1 }, $set: { verifiedAt: new Date() } };
  if (purpose === 'reset') {
    if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72)
      throw fail(400, 'Use at least 12 characters and at most 72 bytes');
    if (!(await User.exists(query))) throw fail(400, 'Link expired or already used');
    patch.$set.password = await bcrypt.hash(password, 12);
    patch.$inc = { sessionVersion: 1 };
  }
  const user = await User.findOneAndUpdate(query, patch, { returnDocument: 'after' });
  if (!user) throw fail(400, 'Link expired or already used');
}
