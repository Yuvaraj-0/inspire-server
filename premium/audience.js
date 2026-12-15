import { randomBytes, createHash } from 'node:crypto';
import { Router, urlencoded } from 'express';
import { rateLimit } from 'express-rate-limit';
import twilio from 'twilio';
import { z } from 'zod';
import { model, oid, own, read, scope } from './core.js';
import { developmentPlansEnabled, fail, planFor } from '../middleware/tenant.js';
import { canMail } from '../services/mail.js';
import { whatsappConfigured } from '../config/release.js';

export const channel = z.enum(['email', 'whatsapp']);
const hash = value => createHash('sha256').update(value).digest('hex');
// One opt-in per store, customer and channel. Removing it also invalidates queued deliveries.
export const Contact = model('MarketingContact', {
  customerId: oid, channel: String, demo: Boolean, address: String,
  joined: Date, invite: String, expires: Date, unsubscribe: String,
}, [{ customerId: 1, channel: 1, demo: 1 }]);
Contact.schema.index({ storeId: 1, channel: 1, demo: 1, address: 1 }, {
  unique: true, partialFilterExpression: { address: { $type: 'string' } },
});
Contact.schema.index({ invite: 1 }, { sparse: true });
Contact.schema.index({ unsubscribe: 1 }, { sparse: true });
Contact.schema.index({ expires: 1 }, { expireAfterSeconds: 0 });

export function available(kind) {
  const e = process.env;
  if (developmentPlansEnabled()) return 'preview';
  if (!e.API_ORIGIN?.startsWith('https://') || !e.CLIENT_BASE_URL?.startsWith('https://')) return 'off';
  if (kind === 'email') return canMail() && e.MARKETING_EMAIL_ENABLED === 'true' ? 'live' : 'off';
  return e.WHATSAPP_MARKETING_ENABLED === 'true' && whatsappConfigured(e) ? 'live' : 'off';
}
export function audience(req, kind) {
  return { ...scope(req), channel: kind, demo: developmentPlansEnabled(), joined: { $type: 'date' } };
}
export function preferences(router) {
  router.get('/marketing', async (req, res) => {
    const rows = await Contact.find({ ...own(req), demo: developmentPlansEnabled(), joined: { $type: 'date' } })
      .select('channel').lean();
    const { features } = await planFor(req.store.ownerId);
    res.json({
      subscribed: rows.map(row => row.channel),
      verified: !!req.user.verifiedAt,
      email: features.premiumTools ? available('email') : 'off',
      whatsapp: features.premiumTools ? available('whatsapp') : 'off',
    });
  });
  router.put('/marketing', rateLimit({ windowMs: 60000, limit: 20 }), async (req, res) => {
    const { channel: kind, consent } = read(z.object({ channel, consent: z.boolean() }).strict(), req.body);
    const demo = developmentPlansEnabled();
    const key = { ...own(req), channel: kind, demo };
    if (!consent) {
      await Contact.deleteOne(key);
      return res.json({ ok: true });
    }
    if (!(await planFor(req.store.ownerId)).features.premiumTools) throw fail(403, 'This store has paused offers');
    if (available(kind) === 'off') throw fail(503, 'This channel is unavailable');
    if (kind === 'email' && !demo && !req.user.verifiedAt) throw fail(403, 'Verify your email first');
    if (kind === 'whatsapp' && !demo) {
      if (await Contact.exists({ ...key, joined: { $exists: true } })) return res.json({ ok: true });
      const token = randomBytes(16).toString('hex');
      await Contact.updateOne({ ...key, joined: { $exists: false } },
        { $set: { invite: hash(token), expires: new Date(Date.now() + 900000) } }, { upsert: true });
      const message = 'JOIN ' + token + ' I agree to WhatsApp offers from ' + req.store.name;
      return res.json({ link: 'https://wa.me/' + process.env.TWILIO_WHATSAPP_FROM.slice(1) +
        '?text=' + encodeURIComponent(message) });
    }
    const address = demo ? String(req.user._id) : req.user.email;
    await Contact.updateOne(key, { $setOnInsert: { address, joined: new Date(), unsubscribe: randomBytes(24).toString('hex') } }, { upsert: true });
    res.json({ ok: true });
  });
}

export const marketingHooks = Router();
marketingHooks.use(urlencoded({ extended: false, limit: '32kb' }));
marketingHooks.post('/whatsapp', async (req, res) => {
  const e = process.env;
  const url = e.API_ORIGIN + '/api/marketing/whatsapp';
  if (!e.TWILIO_AUTH_TOKEN || !e.TWILIO_ACCOUNT_SID || !e.TWILIO_WHATSAPP_FROM ||
      !req.is('application/x-www-form-urlencoded') || req.originalUrl !== '/api/marketing/whatsapp' ||
      !twilio.validateRequest(e.TWILIO_AUTH_TOKEN, req.get('x-twilio-signature') || '', url, req.body)) {
    throw fail(403, 'Invalid messaging signature');
  }
  const { From, To, AccountSid, Body, OptOutType } = req.body;
  if (To !== 'whatsapp:' + e.TWILIO_WHATSAPP_FROM || AccountSid !== e.TWILIO_ACCOUNT_SID ||
      typeof From !== 'string' || !/^whatsapp:\+[1-9]\d{7,14}$/.test(From)) throw fail(400, 'Invalid sender');
  const command = String(Body || '').trim();
  const match = /^JOIN ([a-f0-9]{32})(?:\s|$)/i.exec(command);
  const address = From.slice('whatsapp:'.length);
  const filter = { channel: 'whatsapp', demo: false };
  if (OptOutType === 'STOP' || /^(stop|stopall|cancel|end|unsubscribe|quit)$/i.test(command)) {
    // This sender is shared. STOP applies to every store that uses the number.
    await Contact.deleteMany({ ...filter, address });
  } else if (match && available('whatsapp') === 'live') {
    await Contact.updateOne(
      { ...filter, invite: hash(match[1]), expires: { $gt: new Date() } },
      { $set: { address, joined: new Date() }, $unset: { invite: 1, expires: 1 } },
    ).catch(err => { if (err.code !== 11000) throw err; });
  }
  res.type('text/xml').send('<Response/>');
});

// GET must be safe when mail clients scan links. POST supports one-click unsubscribe.
marketingHooks.get('/unsubscribe', (req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(
    '<html lang="en"><title>Email preferences</title><main><h1>Store offers</h1><form method="post"><button>Unsubscribe from promotional email</button></form></main></html>',
  );
});
marketingHooks.post('/unsubscribe', async (req, res) => {
  const token = req.query.token;
  if (typeof token === 'string' && /^[0-9a-f]{48}$/.test(token)) {
    await Contact.deleteOne({ channel: 'email', demo: false, unsubscribe: token });
  }
  res.set('Cache-Control', 'no-store').type('text').send('Promotional emails stopped for this subscription.');
});
