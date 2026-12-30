import mongoose from 'mongoose';
import Store from '../models/Store.js';
import Subscription from '../models/Subscription.js';
import { fail, planFor } from '../middleware/tenant.js';
import { partnerConfig } from '../config/partner.js';

// Only retain the verified decision, never the provider's business/KYC payload.
// This also covers the interval between hosted sign-up and OAuth token exchange.
const bankStates = ['not_initiated', 'initiated', 'pending', 'in_progress', 'verified', 'failed', 'rejected', 'needs_clarification'];
const decision = new mongoose.Schema({
  state: String, at: Number, received: Date,
  kyc: { type: String, enum: ['pending', 'under_review', 'needs_clarification', 'approved', 'rejected'] },
  bank: { type: String, enum: bankStates },
}, { _id: false });
const Evidence = mongoose.model('RazorpayApproval', new mongoose.Schema({
  _id: String, account: decision, gateway: decision, stoppedAt: Date, terminalAt: Number, revision: Number,
}));
const key = ({ mode, clientId }, merchant) => JSON.stringify([mode, clientId, merchant]);
const priority = ['activated', 'kyc_pending', 'under_review', 'needs_clarification', 'suspended', 'rejected'];
const idMatches = (value, merchant) => value === merchant || value === merchant.slice(4);
const confirmed = item => item?.state === 'activated';

// The account activation form tracks KYC. Gateway approval alone says nothing
// about that form or the settlement bank. Never persist the form itself.
function verification(state, entity) {
  const detail = entity.merchant_detail ?? entity.detail;
  const bank = detail?.bank_details_verification_status;
  const kyc = state === 'kyc_pending' ? 'pending' :
    state === 'activated' && detail?.activation_status === 'activated' ? 'approved' :
    ['under_review', 'needs_clarification', 'rejected'].includes(state) ? state : null;
  return { kyc, bank: bankStates.includes(bank) ? bank : null };
}

export async function recordOnboarding(config, event, canMatch) {
  if ((event.mode !== undefined && event.mode !== config.mode) ||
      (event.client_id !== undefined && event.client_id !== config.clientId)) {
    throw fail(403, 'Unexpected Razorpay environment');
  }
  const match = /^(account|product\.payment_gateway)\.(activated|under_review|needs_clarification|suspended|rejected|activated_kyc_pending)$/.exec(event.event);
  if (!match) return false;
  const stream = match[1] === 'account' ? 'account' : 'gateway';
  const state = match[2] === 'activated_kyc_pending' ? 'kyc_pending' : match[2];
  if (stream === 'gateway' && state === 'kyc_pending') return false;
  const merchant = event.account_id;
  const entity = event.payload?.[stream === 'account' ? 'account' : 'merchant_product']?.entity;
  const at = event.created_at;
  if (!/^acc_[A-Za-z0-9]{1,64}$/.test(merchant) || !Number.isSafeInteger(at) || at < 1 ||
      at > Math.floor(Date.now()/1000) + 60 || !entity) throw fail(400, 'Invalid onboarding notification');
  if (!idMatches(stream === 'account' ? entity.id : entity.merchant_id, merchant) ||
      [entity.merchant_id, entity.account_id].some(id => id !== undefined && !idMatches(id, merchant))) {
    throw fail(403, 'Conflicting merchant identity');
  }
  if (state === 'activated' && ((stream === 'account' && entity.activated !== true) ||
      (stream === 'gateway' && entity.activation_status !== 'activated') ||
      (stream === 'account' && config.mode === 'live' && entity.live !== true) ||
      [entity.activation_status, entity.detail?.activation_status, entity.merchant_detail?.activation_status]
        .some(s => s != null && s !== state))) {
    throw fail(400, 'Conflicting activation notification');
  }
  if (!await canMatch(merchant, at)) throw fail(403, 'Unexpected merchant');
  const _id = key(config, merchant);
  // A single compare-and-swap covers both streams and the consent barrier.
  // Provider time orders updates. A restrictive decision wins a tie.
  for (let attempt = 0; attempt < 10; attempt++) {
    const previous = await Evidence.findById(_id).lean();
    const current = previous?.[stream];
    const newer = !current || at > current.at || (at === current.at &&
      priority.indexOf(state) > priority.indexOf(current.state));
    // If reactivation arrived first, keep that newer provider status but retire
    // any consent predating the suspension. Redelivery must not undo a later opt-in.
    const terminal = ['suspended', 'rejected'].includes(state) && at > (previous?.terminalAt || 0);
    if (!newer && !terminal) return true;
    const received = new Date();
    const change = newer ? { [stream]: {
      state, at, received, ...(stream === 'account' && verification(state, entity)),
    } } : {};
    if (terminal) change.terminalAt = at;
    if (newer && (terminal || (confirmed(current) && state !== 'activated'))) {
      change.stoppedAt = received;
    } else if (terminal && at * 1000 > +(previous?.stoppedAt || 0)) {
      change.stoppedAt = new Date(Math.min(received.getTime(), (at + 1) * 1000 - 1));
    }
    if (!previous) {
      try {
        await Evidence.create({ _id, ...change, revision: 1 });
        return true;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    } else {
      const updated = await Evidence.updateOne({ _id, revision: previous.revision },
        { $set: change, $inc: { revision: 1 } });
      if (updated.modifiedCount) return true;
    }
  }
  throw fail(503, 'Retry onboarding notification');
}

// Bind consent to uninterrupted Premium access, including a downgrade followed
// by an upgrade between requests. Regular subscription renewals keep consent.
export async function accessKey(storeId, owner) {
  const [store, plan] = await Promise.all([
    Store.findOne({ _id: storeId, ownerId: owner, isActive: true }).select('_id +paymentRevision').lean(),
    planFor(owner),
  ]);
  if (!store || !plan.features.premiumTools) return null;
  const subscription = plan.status === 'active' &&
    await Subscription.findOne({ userId: owner }).select('razorpaySubId +paymentRevision').lean();
  return JSON.stringify([store.paymentRevision || 0, plan.plan, plan.status,
    subscription?.razorpaySubId, subscription?.paymentRevision || 0]);
}

export const needsReconnect = row => !!row && (row.reconnect || !(row.refreshUntil > new Date()));

export async function eligibility(row, owner) {
  const config = partnerConfig();
  if (!config || !row || !row.owner.equals(owner) || row.mode !== config.mode || row.clientId !== config.clientId)
    return { enabled: false, ready: false };
  const checkedAt = new Date();
  const [record, access] = await Promise.all([
    Evidence.findById(key(config, row.merchant)).lean(), accessKey(row.storeId, owner),
  ]);
  const since = row.startedAt || row.createdAt;
  const { account, gateway, stoppedAt } = record || {};
  const required = [account];
  if (gateway || config.requireGateway) required.push(gateway);
  const current = item => item && item.at >= Math.floor(+since / 1000) && item.received >= since;
  const confirmedForConnection = item => confirmed(item) && current(item);
  const blocked = required.filter(item => item && !confirmed(item))
    .sort((a, b) => priority.indexOf(b.state) - priority.indexOf(a.state))[0];
  const status = blocked?.state || (required.every(confirmedForConnection) ? 'activated' : 'awaiting_confirmation');
  const latest = Math.max(0, ...required.filter(current).map(item => item.at));
  const showAccount = current(account) && !needsReconnect(row);
  const verificationStatus = {
    kyc: showAccount ? account.kyc ?? null : null,
    bank: showAccount ? account.bank ?? null : null,
    updatedAt: showAccount ? new Date(account.at * 1000) : null,
  };
  const ready = !!access && config.checkout && !needsReconnect(row) && status === 'activated';
  // A test token can exercise Checkout without asserting anything about KYC or settlements.
  // Never replace a restrictive decision, a required gateway check or a previous suspension.
  const testAvailable = config.mode === 'test' && config.testStore === String(row.storeId) &&
    !!access && config.checkout && !needsReconnect(row) && !!row.connection &&
    status === 'awaiting_confirmation' && !record?.terminalAt && !record?.stoppedAt &&
    (!gateway && !config.requireGateway || confirmedForConnection(gateway));
  const consent = !!access && row.access === access && !!row.consentAt && (!stoppedAt || row.consentAt > stoppedAt);
  const autoEnable = consent && !!row.autoEnable && !row.paused;
  const testEnabled = testAvailable && consent && !!row.testOnly && !!row.enabled;
  const enabled = !row.paused && (testEnabled || (ready && (autoEnable || (consent && !!row.enabled))));
  return { enabled, ready, testAvailable, autoEnable, status, access, checkedAt, verificationStatus, paused: !!row.paused || (!!row.consentAt && !consent),
    confirmedAt: latest ? new Date(latest * 1000) : null };
}
