import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { partnerConfig } from '../config/partner.js';
import { fail } from '../middleware/tenant.js';
import { oid, read, scope, preference } from './core.js';
import { serial } from '../services/inventory.js';
import { accessKey, needsReconnect, recordOnboarding } from './onboarding.js';
export { needsReconnect };

const day = 86400000;
const digest = value => createHash('sha256').update(value).digest('hex');
const nonce = () => randomBytes(32).toString('hex');
const opaque = z.string().regex(/^[0-9a-f]{64}$/);
const pendingSchema = new mongoose.Schema({
  storeId: { type: oid, unique: true }, owner: oid, clientId: String, mode: String,
  state: { type: String, unique: true }, ticket: String, code: String,
  expires: { type: Date, expires: 0 },
  startedAt: Date, autoEnable: Boolean, access: String, previous: String,
});
const Pending = mongoose.model('RazorpayAuthorization', pendingSchema);
const linkSchema = new mongoose.Schema({
  storeId: { type: oid, unique: true, required: true }, owner: oid, mode: String, clientId: String,
  merchant: { type: String, required: true }, sealed: { type: String, select: false },
  expires: Date, refreshUntil: Date, lockUntil: Date, enabled: Boolean, reconnect: Boolean, testOnly: Boolean,
  startedAt: Date, connection: String, autoEnable: Boolean, paused: Boolean, consentAt: Date, access: String,
}, { timestamps: true });
// One destination per store and a deterministic owner for every app webhook.
linkSchema.index({ mode: 1, merchant: 1 }, { unique: true });
const Link = mongoose.model('RazorpayMerchant', linkSchema);
const appScope = config => ({ mode: config.mode, clientId: config.clientId });
const context = (row, purpose) =>
  JSON.stringify([purpose, String(row.storeId), String(row.owner), row.clientId, row.mode, row.merchant || row.state]);

function seal(config, row, purpose, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.key, iv);
  cipher.setAAD(Buffer.from(context(row, purpose)));
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
function open(config, row, purpose, sealed) {
  try {
    const bytes = Buffer.from(sealed, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', config.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(context(row, purpose)));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
  } catch { throw fail(503, 'The payment connection is unavailable. Contact support.'); }
}

async function razorpay(url, body, bearer) {
  let response;
  let invalidToken = false;
  try {
    response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
      body: body && JSON.stringify(body),
    });
    if (response.ok) return response.status === 204 ? {} : await response.json();
    if (response.status === 400 && url === 'https://auth.razorpay.com/revoke') {
      const data = await response.json();
      invalidToken = data?.error === 'invalid_token' || data?.error?.code === 'invalid_token';
    }
  } catch { /* Do not surface provider payloads or request headers. */ }
  const error = fail(502, 'Razorpay could not complete this request. Please try again.');
  error.providerStatus = response?.status;
  error.invalidToken = invalidToken;
  throw error;
}
function auth(config, path, body) {
  return razorpay('https://auth.razorpay.com/' + path, {
    client_id: config.clientId, client_secret: config.secret, ...body,
  });
}
function credentials(config, row, data) {
  if (!/^acc_[a-zA-Z0-9]+$/.test(row.merchant || '') ||
      (data.razorpay_account_id !== undefined && data.razorpay_account_id !== row.merchant) ||
      data.token_type?.toLowerCase() !== 'bearer' ||
      !data.public_token?.startsWith('rzp_' + config.mode + '_oauth_') ||
      ![data.access_token, data.refresh_token].every(v => typeof v === 'string' && v.length) ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 365 * 86400) {
    throw fail(502, 'Razorpay returned an unexpected account or payment mode.');
  }
  return {
    sealed: seal(config, row, 'tokens', {
      access: data.access_token, refresh: data.refresh_token, key: data.public_token,
    }),
    expires: new Date(Date.now() + data.expires_in * 1000),
    refreshUntil: new Date(Date.now() + 180 * day), reconnect: false,
  };
}

export function partnerRoutes(seller) {
  seller.post('/payments/razorpay/start', async (req, res) => {
    const config = partnerConfig();
    if (!config) throw fail(503, 'Razorpay Partner setup is not available yet.');
    const input = read(z.object({ autoEnable: z.boolean().optional(), mode: z.enum(['test','live']).optional() }).strict(), req.body);
    if (!config.checkout || ((input.mode || input.autoEnable) && input.mode !== config.mode))
      throw fail(409, 'Payment mode unavailable. Refresh before continuing.');
    const access = await accessKey(req.store.id, req.user._id);
    if (!access) throw fail(403, 'An active Premium store is required.');
    const previous = await partnerLink(req.store.id);
    if (previous && (!previous.owner.equals(req.user._id) || !needsReconnect(previous)))
      throw fail(409, 'A merchant is already connected. Refresh Payments.');
    const state = nonce();
    await Pending.findOneAndUpdate(scope(req), {
      $set: { ...appScope(config), owner: req.user._id, state: digest(state), expires: new Date(Date.now() + 600000),
        access, autoEnable: !!input.autoEnable, startedAt: new Date(), previous: previous?.id || null },
      $unset: { ticket: 1, code: 1 },
    }, { upsert: true });
    const query = new URLSearchParams({
      client_id: config.clientId, response_type: 'code', redirect_uri: config.redirect,
      scope: 'read_write', state,
    });
    res.json({ url: 'https://auth.razorpay.com/authorize?' + query });
  });

  seller.post('/payments/razorpay/finish', async (req, res) => {
    const config = partnerConfig();
    if (!config) throw fail(503, 'Razorpay Partner setup is not available yet.');
    const { state, ticket } = read(z.object({ state: opaque, ticket: opaque }).strict(), req.body);
    const row = await Pending.findOneAndUpdate({
      ...scope(req), ...appScope(config), owner: req.user._id, expires: { $gt: new Date() },
      state: digest(state), ticket: digest(ticket),
    }, { $set: { ticket: 'consumed' }, $unset: { code: 1 } }, { returnDocument: 'before' });
    if (!row) throw fail(409, 'Connection expired or already used. Start again from Payments.');
    await serial(req.store.id, async () => {
      if (!config.checkout || !row.access || row.access !== await accessKey(req.store.id, row.owner))
        throw fail(409, 'Store access changed. Start again from Payments.');
      const data = await auth(config, 'token', {
        grant_type: 'authorization_code', redirect_uri: config.redirect, mode: config.mode,
        code: open(config, row, 'code', row.code),
      });
      const identity = { ...scope(req), ...appScope(config), owner: req.user._id, merchant: data.razorpay_account_id };
      const tokens = credentials(config, identity, data);
      if (!await Pending.exists({ _id: row.id, state: row.state, ticket: 'consumed', expires: { $gt: new Date() } }))
        throw fail(409, 'Connection expired or replaced. Start again from Payments.');
      // Never silently move payments to a different account, or enable live money on OAuth return.
      try {
        const update = { ...tokens, enabled: false, testOnly: false, paused: false, connection: nonce(), startedAt: row.startedAt,
          autoEnable: row.autoEnable, consentAt: row.autoEnable ? row.startedAt : null, access: row.access };
        if (row.previous) {
          const changed = await Link.updateOne({ ...identity, _id: row.previous,
            $or: [{ reconnect: true }, { refreshUntil: { $lte: new Date() } }] },
          { $set: update, $inc: { __v: 1 }, $unset: { lockUntil: 1 } });
          if (!changed.matchedCount) throw fail(409, 'Reconnect the same account or start again from Payments.');
        } else {
          await Link.create({ ...identity, ...update });
        }
      } catch (error) {
        if (error.code === 11000) throw fail(409, 'Account already linked. Disconnect the previous account first.');
        throw error;
      }
      await preference(req, { online: false });
    }).finally(() => Pending.deleteOne({ _id: row.id, state: row.state }));
    res.json({ ok: true });
  });
}

// Only a single-use ticket goes to the dashboard. The original browser must also
// present its state and an authenticated Premium seller session before exchange.
export async function partnerCallback(req, res) {
  const config = partnerConfig();
  if (!config) throw fail(404, 'Payment connection unavailable');
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const back = result => res.redirect(303, config.dashboard + '#razorpay=' + result);
  if (!opaque.safeParse(req.query.state).success) return back('invalid');
  const filter = {
    ...appScope(config), state: digest(req.query.state), ticket: { $exists: false }, expires: { $gt: new Date() },
  };
  if (req.query.error || typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 4096) {
    await Pending.deleteOne(filter);
    return back('cancelled');
  }
  const row = await Pending.findOne(filter);
  if (!row) return back('invalid');
  const ticket = nonce();
  const changed = await Pending.updateOne({ ...filter, _id: row.id }, {
    $set: { ticket: digest(ticket), code: seal(config, row, 'code', req.query.code) },
  });
  return back(changed.modifiedCount ? ticket : 'invalid');
}

export async function partnerLink(storeId) {
  const config = partnerConfig();
  const row = config && await Link.findOne({ storeId, ...appScope(config) });
  // Earlier OAuth grants predate connection IDs. Bind the confirmation to this exact
  // grant without writing on reads. Reconnect always replaces it with a fresh nonce.
  if (row && !row.connection && config.mode === 'test' && config.testStore === String(row.storeId)) {
    row.connection = digest(JSON.stringify([row.id, row.createdAt, row.merchant, row.owner, row.storeId, row.clientId, row.mode]));
  }
  return row;
}
export async function partnerStatus(req, res) {
  const row = await partnerLink(req.store.id);
  res.set('Cache-Control', 'private, no-store').json({ linked: !!row?.owner.equals(req.user._id) });
}
export function partnerStore(merchant) {
  const config = partnerConfig();
  return config && Link.findOne({ merchant, ...appScope(config) }).select('storeId');
}
export function onboardingPending(req, config) {
  return Pending.exists({ ...scope(req), ...appScope(config), owner: req.user._id, expires: { $gt: new Date() } });
}
export function onboardingHook(config, event) {
  return recordOnboarding(config, event, async (merchant, at) => {
    if (await partnerStore(merchant)) return true;
    // Razorpay knows the account before the OAuth callback reveals its ID to us.
    // Pending evidence can only be used by the exact ID returned by token exchange.
    return Pending.exists({ ...appScope(config), expires: { $gt: new Date() },
      startedAt: { $lt: new Date((at + 1) * 1000) } });
  });
}
export async function setPartnerEnabled(row, enabled, decision, testOnly = false) {
  if (testOnly && (!enabled || row.mode !== 'test' || !decision?.testAvailable))
    throw fail(409, 'Test checkout is unavailable. Refresh the payment status.');
  if (enabled && !testOnly && !decision?.ready) throw fail(409, 'Wait for Razorpay approval or reconnect your account.');
  const result = await Link.updateOne({ ...current(row), lockUntil: { $not: { $gt: new Date() } } }, {
    $set: { enabled, testOnly, ...(testOnly && { connection: row.connection }),
      autoEnable: false, paused: !enabled, consentAt: enabled ? decision.checkedAt : null,
      access: enabled ? decision.access : null }, $inc: { __v: 1 },
  });
  if (!result.matchedCount) throw fail(409, 'Payment connection changed. Reload and try again.');
  row.__v++;
}
const current = row => ({ _id: row.id, storeId: row.storeId, __v: row.__v });
async function invalidate(row) {
  await Link.updateOne(current(row), { $set: { reconnect: true, enabled: false, autoEnable: false, consentAt: null } });
}
async function renew(config, row) {
  const filter = current(row);
  const claimed = await Link.findOneAndUpdate({
    ...filter, $or: [{ lockUntil: null }, { lockUntil: { $lt: new Date() } }],
  }, { $set: { lockUntil: new Date(Date.now() + 30000) } }).select('+sealed');
  if (!claimed) throw fail(503, 'Payment connection is updating. Please retry.');
  try {
    const tokens = open(config, claimed, 'tokens', claimed.sealed);
    const data = await auth(config, 'token', { grant_type: 'refresh_token', refresh_token: tokens.refresh });
    const refreshed = await Link.findOneAndUpdate(filter, {
      $set: credentials(config, claimed, data), $inc: { __v: 1 }, $unset: { lockUntil: 1 },
    }, { returnDocument: 'after' }).select('+sealed');
    if (!refreshed) throw fail(409, 'Payment connection changed. Retry checkout.');
    return refreshed;
  } catch (err) {
    if ([400, 401, 403].includes(err.providerStatus)) await invalidate(row);
    await Link.updateOne(filter, { $unset: { lockUntil: 1 } });
    throw err;
  }
}
export async function partnerProvider(storeId, merchant) {
  const config = partnerConfig();
  if (!config) return null;
  let row = await Link.findOne({ storeId, merchant, ...appScope(config) }).select('+sealed');
  if (!row || needsReconnect(row)) return null;
  if (+row.expires < Date.now() + 60000) row = await renew(config, row);
  const tokens = open(config, row, 'tokens', row.sealed);
  async function api(path, body) {
    try {
      return await razorpay('https://api.razorpay.com/v1/' + path, body, tokens.access);
    } catch (error) {
      if (error.providerStatus === 401) await invalidate(row);
      throw error;
    }
  }
  return {
    merchant, oauth: true, mode: row.mode === 'live' ? 'razorpay' : 'razorpay_test',
    key: tokens.key, secret: config.secret,
    rp: {
      orders: {
        create: payload => api('orders', payload),
        // Limit the read to the current second onward. No order or customer data is retained.
        checkAccess: async () => {
          const result = await api('orders?count=1&from=' + Math.floor(Date.now() / 1000));
          return result?.entity === 'collection' && Array.isArray(result.items);
        },
      },
      payments: { fetch: id => api('payments/' + encodeURIComponent(id)) },
      refunds: { fetch: id => api('refunds/' + encodeURIComponent(id)) },
    },
  };
}

// Renew ahead of time even for quiet stores. Checkout also renews on demand
// if a sleeping API missed the maintenance window.
export async function renewPartners() {
  const config = partnerConfig();
  if (!config) return;
  const due = await Link.find({
    ...appScope(config), reconnect: false, expires: { $lte: new Date(Date.now() + day) },
    refreshUntil: { $gt: new Date() }, $or: [{ lockUntil: null }, { lockUntil: { $lt: new Date() } }],
  }).sort({ expires: 1 }).limit(5);
  for (const row of due) {
    try { await renew(config, row); }
    catch { console.warn('Razorpay account renewal deferred'); }
  }
}

export async function disconnectPartner(req) {
  const config = partnerConfig();
  const row = config && await Link.findOne({ ...scope(req), owner: req.user._id, ...appScope(config) }).select('+sealed');
  if (!row) throw fail(404, 'No connected Razorpay account');
  if (row.lockUntil > new Date()) throw fail(409, 'Payment connection is updating. Please retry.');
  await setPartnerEnabled(row, false);
  await preference(req, { online: false });
  await Pending.deleteOne(scope(req));
  const tokens = open(config, row, 'tokens', row.sealed);
  for (const [hint, token] of [['access_token', tokens.access], ['refresh_token', tokens.refresh]]) {
    try { await auth(config, 'revoke', { token_type_hint: hint, token }); }
    catch (error) {
      // A token may already be expired or revoked.
      if (!error.invalidToken) throw error;
    }
  }
  const removed = await Link.deleteOne(current(row));
  if (!removed.deletedCount) throw fail(409, 'Connection changed. Please retry.');
}
