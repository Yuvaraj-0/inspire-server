import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Contact, audience, available, channel } from './audience.js';
import { model, oid, read, record, scope, found, text } from './core.js';
import { fail, planFor } from '../middleware/tenant.js';
import Store from '../models/Store.js';
import User from '../models/User.js';
import { connectedHost } from './identity.js';
import { mail } from '../services/mail.js';

const Broadcast = model('Broadcast', {
  ownerId: oid, channel: String, name: String, subject: String, message: String,
  mode: String, state: String, scheduled: Date, total: Number, pending: [oid], claim: String,
  accepted: { type: Number, default: 0 }, skipped: { type: Number, default: 0 },
  failed: { type: Number, default: 0 }, simulated: { type: Number, default: 0 },
});
Broadcast.schema.index({ state: 1, scheduled: 1, updatedAt: 1 });
Broadcast.schema.index({ storeId: 1, ownerId: 1, createdAt: -1 });
const fields = z.object({
  channel, name: text(90).min(1), subject: text(120).regex(/^[^\r\n]*$/), message: text(3000).min(1),
}).strict().refine(c => c.channel === 'email' ? !!c.subject : !c.subject && c.message.length <= 500 &&
  !/[\r\n\t]| {5}/.test(c.message), 'Provide an email subject or a single WhatsApp line up to 500 characters');
const maxAudience = 5000;
const ownStore = req => ({ ...scope(req), ownerId: req.user._id });
const target = req => ({ ...record(req), ownerId: req.user._id });

export function broadcasts(seller) {
  seller.get('/broadcasts', async (req, res) => {
    const project = '-pending -claim -ownerId -storeId -__v';
    const open = ['draft', 'queued', 'sending'];
    const [email, whatsapp, current, history] = await Promise.all([
      Contact.countDocuments(audience(req, 'email')), Contact.countDocuments(audience(req, 'whatsapp')),
      // Keep every cancellable campaign accessible even when newer ones have finished.
      Broadcast.find({ ...ownStore(req), state: { $in: open } }).select(project).sort({ createdAt: -1 }),
      Broadcast.find({ ...ownStore(req), state: { $nin: open } }).select(project).sort({ updatedAt: -1 }).limit(100),
    ]);
    res.json({ email: { count: email, mode: available('email') },
      whatsapp: { count: whatsapp, mode: available('whatsapp') }, rows: [...current, ...history] });
  });
  seller.post('/broadcasts', async (req, res) => {
    const draft = read(fields, req.body);
    const row = await Broadcast.create({ ...ownStore(req), ...draft, state: 'draft' });
    res.status(201).json({ id: row.id });
  });
  seller.put('/broadcasts/:id', async (req, res) => {
    const draft = read(fields, req.body);
    found(await Broadcast.findOneAndUpdate({ ...target(req), state: 'draft' }, { $set: draft }));
    res.json({ ok: true });
  });
  seller.post('/broadcasts/:id/queue', async (req, res) => {
    const input = read(z.object({
      mode: z.enum(['live', 'preview']), count: z.number().int().positive(),
      revision: z.string().datetime(), scheduled: z.string().datetime().optional(),
    }).strict(), req.body);
    const row = found(await Broadcast.findOne(target(req)));
    if (row.state !== 'draft' || row.updatedAt.toISOString() !== input.revision)
      throw fail(409, 'Draft changed or already queued. Refresh and review it again.');
    if (!req.store.isActive) throw fail(409, 'Activate the store before sending');
    const mode = available(row.channel);
    if (mode === 'off') throw fail(503, 'Delivery is not configured for this channel');
    if (mode !== input.mode) throw fail(409, 'Delivery mode changed. Review again.');
    const scheduled = input.scheduled ? new Date(input.scheduled) : new Date();
    if (input.scheduled && +scheduled <= Date.now()) throw fail(400, 'Select a future time');
    const contacts = await Contact.find(audience(req, row.channel)).select('_id').limit(maxAudience + 1).lean();
    if (contacts.length > maxAudience) throw fail(400, 'Campaigns support up to 5,000 subscribers');
    if (!contacts.length || contacts.length !== input.count) throw fail(409, 'Audience changed. Refresh before sending.');
    const result = await Broadcast.updateOne({ ...target(req), state: 'draft', updatedAt: row.updatedAt },
      { $set: { scheduled, mode, total: contacts.length, pending: contacts.map(c => c._id), state: 'queued' } });
    if (!result.modifiedCount) throw fail(409, 'Campaign already queued or changed');
    if (mode === 'preview' && !input.scheduled) await processBroadcasts(30, row._id);
    res.json({ ok: true });
  });
  seller.post('/broadcasts/:id/cancel', async (req, res) => {
    found(await Broadcast.findOneAndUpdate({ ...target(req), state: { $in: ['draft', 'queued', 'sending'] } },
      { $set: { state: 'cancelled', pending: [] } }));
    res.json({ ok: true });
  });
}

async function sendWhatsApp(to, store, message, link) {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_CONTENT_SID, TWILIO_WHATSAPP_FROM } = process.env;
  const res = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json', {
    method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
    headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64') },
    body: new URLSearchParams({
      From: 'whatsapp:' + TWILIO_WHATSAPP_FROM, To: 'whatsapp:' + to,
      ContentSid: TWILIO_CONTENT_SID, ContentVariables: JSON.stringify({ 1: store, 2: message, 3: link }),
    }),
  });
  if (!res.ok || !(await res.json()).sid) throw Error('WhatsApp submission failed');
}

async function deliver(row, store) {
  const userFilter = { suspended: { $ne: true } };
  const contact = await Contact.findOne({ _id: row.pending[0], storeId: row.storeId, channel: row.channel,
    demo: row.mode === 'preview', joined: { $type: 'date' } });
  if (!contact) return 'skipped';
  const user = await User.findOne({ _id: contact.customerId, ...userFilter }).select('email verifiedAt');
  if (!user) return 'skipped';
  if (row.mode === 'preview') return 'simulated';
  if (row.channel === 'email' && (!user.verifiedAt || user.email !== contact.address)) return 'skipped';
  const name = store.name.replace(/\s+/g, ' ');
  const host = await connectedHost(store);
  const link = (host ? 'https://' + host : (process.env.PUBLIC_STOREFRONT_URL || process.env.CLIENT_BASE_URL) + '/s/' + store.slug) + '/products';
  if (row.channel === 'email') {
    const stop = process.env.API_ORIGIN + '/api/marketing/unsubscribe?token=' + contact.unsubscribe;
    await mail(user.email, name + ' · ' + row.subject,
      row.message + '\n\nShop ' + name + '\n' + link + '\n\nYou signed up for offers from ' + name +
      '.\nUnsubscribe\n' + stop, 'offer-' + row.id + '-' + contact.id, stop);
  } else {
    await sendWhatsApp(contact.address, name, row.message, link);
  }
  return 'accepted';
}

// Claim one recipient atomically. Uncertain submissions are never automatically replayed.
export async function processBroadcasts(limit = 30, previewId) {
  const filter = previewId ? { _id: previewId, mode: 'preview' } : {};
  await Broadcast.updateMany({ ...filter, state: 'sending', updatedAt: { $lt: new Date(Date.now() - 900000) } },
    { $set: { state: 'review' }, $unset: { claim: 1 } });
  for (let i = 0; i < limit; i++) {
    const claim = randomUUID();
    const row = await Broadcast.findOneAndUpdate(
      { ...filter, state: 'queued', scheduled: { $lte: new Date() }, 'pending.0': { $exists: true } },
      { $set: { state: 'sending', claim }, $pop: { pending: -1 } },
      { sort: { scheduled: 1, updatedAt: 1 }, returnDocument: 'before', projection: { pending: { $slice: 1 } } },
    );
    if (!row) break;
    const guard = { _id: row._id, storeId: row.storeId, claim };
    const store = await Store.findOne({ _id: row.storeId, isActive: true, ownerId: row.ownerId });
    if (!store || !(await planFor(row.ownerId)).features.premiumTools ||
        available(row.channel) !== row.mode || !(await User.exists({ _id: row.ownerId, suspended: { $ne: true } }))) {
      await Broadcast.updateOne({ ...guard, state: 'sending' },
        { $set: { state: 'stopped', pending: [] }, $unset: { claim: 1 } });
      continue;
    }
    if (!await Broadcast.exists({ ...guard, state: 'sending' })) continue;
    let outcome;
    try { outcome = await deliver(row, store); } catch { outcome = 'failed'; }
    const finished = row.accepted + row.failed + row.skipped + row.simulated + 1 >= row.total;
    const update = { $inc: { [outcome]: 1 }, $unset: { claim: 1 } };
    const done = await Broadcast.updateOne({ ...guard, state: 'sending' },
      { ...update, $set: { state: finished ? 'finished' : 'queued' } });
    if (!done.matchedCount) await Broadcast.updateOne({ ...guard, state: 'cancelled' }, update);
    if (row.mode === 'live') await new Promise(resolve => setTimeout(resolve, 550));
  }
}
