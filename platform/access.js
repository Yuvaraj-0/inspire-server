import {
  createHash,
  createHmac,
  timingSafeEqual,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { fail } from '../middleware/tenant.js';
import User from '../models/User.js';
import { Audit } from './models.js';

const sections = {
  owner: [
    'overview',
    'users',
    'customers',
    'stores',
    'products',
    'orders',
    'plans',
    'subscriptions',
    'payments',
    'revenue',
    'tickets',
    'reviews',
    'announcements',
    'guides',
    'operations',
    'staff',
    'audit',
  ],
  support: ['tickets', 'stores', 'reviews'],
  finance: ['revenue', 'subscriptions', 'payments'],
  analyst: ['revenue'],
};
export const hash = (s) => createHash('sha256').update(s).digest('hex');
export function audit(req, action, outcome, extra = {}) {
  return Audit.create({
    actor: req.user?._id,
    role: req.user?.platformRole,
    requestId: req.traceId,
    action,
    outcome,
    ...extra,
  });
}
export async function deny(req, message = 'Platform permission required') {
  await audit(req, 'access', 'denied');
  throw fail(403, message);
}
function key(purpose = 'proof') {
  const raw = process.env.PLATFORM_MFA_KEY;
  if (!raw || raw.length < 32) throw fail(503, 'Platform MFA needs operator configuration');
  return createHmac('sha256', raw)
    .update('platform:' + purpose)
    .digest();
}
function seal(bytes, user) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key('factor'), iv);
  cipher.setAAD(Buffer.from(user));
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}
function open(str, user) {
  const buf = Buffer.from(str, 'base64url'),
    dec = createDecipheriv('aes-256-gcm', key('factor'), buf.subarray(0, 12));
  dec.setAAD(Buffer.from(user));
  dec.setAuthTag(buf.subarray(-16));
  return Buffer.concat([dec.update(buf.subarray(12, -16)), dec.final()]);
}
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function encode(bytes) {
  const bits = [...bytes].map((n) => n.toString(2).padStart(8, '0')).join('');
  return bits
    .match(/.{5}/g)
    .map((n) => alphabet[parseInt(n, 2)])
    .join('');
}
export function totp(bytes, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', bytes).update(counter).digest();
  return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
function recent(req) {
  return req.sessionClaims.iat * 1000 > Date.now() - 600000;
}
export const privileges = (req) => sections[req.user.platformRole] || [];
function ownerPasswordMode(req) {
  if (req.user.platformRole !== 'owner') return false;
  if (process.env.NODE_ENV === 'staging') {
    return process.env.STAGING_OWNER_PASSWORD_ONLY === 'true' &&
      User.db.name === process.env.EXPECTED_DATABASE;
  }
  return (
    process.env.NODE_ENV === 'development' &&
    process.env.LOCAL_OWNER_PASSWORD_ONLY === 'true' &&
    process.env.BIND_HOST === '127.0.0.1' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(process.env.CLIENT_BASE_URL) &&
    req.socket.remoteAddress === '127.0.0.1' &&
    !req.get('x-forwarded-for') && !req.get('forwarded') &&
    User.db.host === '127.0.0.1'
  );
}
function proofKey(req) {
  return key(req.passwordOnly ? 'owner-password:' + process.env.NODE_ENV : 'proof');
}
function grant(req, codes) {
  const proof = jwt.sign(
    { uid: req.user.id, session: req.sessionClaims.jti, role: req.user.platformRole },
    proofKey(req),
    { audience: 'platform', expiresIn: '15m' },
  );
  return { proof, codes, role: req.user.platformRole, sections: privileges(req) };
}
export function authorize(section) {
  return async (req, res, next) => {
    if (!privileges(req).includes(section || req.params.section)) return deny(req);
    next();
  };
}
export function secure(router) {
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!privileges(req).length) return deny(req);
    req.passwordOnly = ownerPasswordMode(req);
    if (req.passwordOnly && !req.localPreview) {
      const maxAge = req.method === 'GET' ? 900 : 600;
      if (req.sessionClaims.authMethod !== 'password' ||
          !(req.sessionClaims.iat * 1000 > Date.now() - maxAge * 1000)) {
        return res.status(401).json({ error: 'Sign in again with your email and password' });
      }
    }
    next();
  });
  const throttle = rateLimit({
    windowMs: 600000,
    limit: 8,
    keyGenerator: (req) => req.user.id,
    message: { error: 'Too many attempts. Try again later.' },
  });
  router.get('/access', async (req, res) => {
    if (req.passwordOnly) {
      await audit(req, req.localPreview ? 'preview-login' : 'password-login', 'success');
      return res.json({ access: { ...grant(req), passwordOnly: true } });
    }
    const user = await User.findById(req.user.id).select('+platformFactor');
    res.json({ enrolled: !!user.platformFactor, recent: recent(req), role: user.platformRole });
  });
  router.post('/enroll', throttle, async (req, res) => {
    if (req.passwordOnly) return deny(req, 'Use your email and password');
    if (!recent(req) || (await User.exists({ _id: req.user._id, platformFactor: { $exists: true } })))
      return deny(req, 'Sign in again or use your existing authenticator');
    const bytes = randomBytes(20);
    const enrollment = jwt.sign({ factor: seal(bytes, req.user.id), session: req.sessionClaims.jti }, key(), {
      audience: 'enrollment',
      expiresIn: '5m',
    });
    await audit(req, 'enroll', 'started');
    res.json({ secret: encode(bytes), enrollment });
  });
  router.post('/verify', throttle, async (req, res) => {
    if (req.passwordOnly) return deny(req, 'Use your email and password');
    const data = z
      .object({
        code: z
          .string()
          .trim()
          .regex(/^(?:[0-9]{6}|[a-f0-9]{24})$/),
        enrollment: z.string().max(1024).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!data.success) return deny(req, 'Check your authenticator code');
    const { code, enrollment } = data.data;
    const user = await User.findById(req.user.id).select('+platformFactor');
    const query = {
      _id: user._id,
      sessionVersion: req.user.sessionVersion,
      platformRole: req.user.platformRole,
      suspended: { $ne: true },
    };
    let update, codes;
    if (code.length === 24 && user.platformFactor) {
      query.recoveryCodes = hash(code);
      update = { $pull: { recoveryCodes: hash(code) } };
    } else {
      let factor = user.platformFactor;
      if (!factor) {
        if (!recent(req) || !enrollment) return deny(req, 'Sign in again to enroll');
        let claim;
        try {
          claim = jwt.verify(enrollment, key(), { audience: 'enrollment', algorithms: ['HS256'] });
        } catch {
          return deny(req, 'Enrollment expired');
        }
        if (!claim.session || claim.session !== req.sessionClaims.jti) return deny(req);
        factor = claim.factor;
        query.platformFactor = { $exists: false };
        codes = Array.from({ length: 8 }, () => randomBytes(12).toString('hex'));
      }
      const bytes = open(factor, req.user.id),
        now = Math.floor(Date.now() / 30000);
      const step = [now, now - 1, now + 1].find(
        (n) => code.length === 6 && timingSafeEqual(Buffer.from(code), Buffer.from(totp(bytes, n))),
      );
      if (!step) return deny(req, 'Check your authenticator code');
      query.$or = [{ factorStep: { $exists: false } }, { factorStep: { $lt: step } }];
      update = {
        $set: { factorStep: step, ...(codes ? { platformFactor: factor, recoveryCodes: codes.map(hash) } : {}) },
      };
    }
    await audit(req, codes ? 'enroll' : 'mfa', 'requested');
    const saved = await User.updateOne(query, update);
    if (!saved.modifiedCount) return deny(req, 'Code invalid or already used');
    await audit(req, codes ? 'enroll' : code.length === 24 ? 'recovery' : 'mfa', 'success');
    res.json(grant(req, codes));
  });
  router.use(async (req, res, next) => {
    let proof;
    try {
      proof = jwt.verify(req.get('X-Platform-Proof'), proofKey(req), {
        audience: 'platform', algorithms: ['HS256'],
      });
    } catch {
      return deny(req, req.passwordOnly ? 'Sign in again' : 'Verify your authenticator again');
    }
    if (
      !proof.session ||
      proof.session !== req.sessionClaims.jti ||
      proof.uid !== req.user.id ||
      proof.role !== req.user.platformRole
    )
      return deny(req);
    if (!req.passwordOnly && req.method !== 'GET' && (!recent(req) || Date.now() - proof.iat * 1000 > 300000))
      return deny(req, 'Sign in and verify again for this change');
    next();
  });
  router.get('/session', (req, res) => res.json({ role: req.user.platformRole, sections: privileges(req) }));
}
