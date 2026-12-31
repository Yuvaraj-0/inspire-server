import mongoose from 'mongoose';
const oid = mongoose.Schema.Types.ObjectId;
function define(name, fields, indexes = []) {
  const schema = new mongoose.Schema(fields, { timestamps: true, strict: 'throw' });
  schema.index({ createdAt: -1, _id: -1 });
  for (const idx of indexes) schema.index(idx);
  return mongoose.model(name, schema);
}
export const Audit = define(
  'PlatformAudit',
  {
    actor: oid,
    role: String,
    action: String,
    target: String,
    storeId: oid,
    requestId: String,
    reason: String,
    outcome: String,
    change: String,
  },
  [
    { actor: 1, createdAt: -1 },
    { target: 1, createdAt: -1 },
  ],
);
export const Ticket = define(
  'PlatformTicket',
  {
    storeId: oid,
    ownerId: oid,
    subject: String,
    assignee: oid,
    priority: { type: String, default: 'normal' },
    status: { type: String, default: 'open' },
    thread: [{ by: oid, internal: Boolean, body: String, at: Date }],
  },
  [
    { storeId: 1, createdAt: -1 },
    { status: 1, createdAt: -1 },
  ],
);
export const Notice = define(
  'PlatformNotice',
  { body: String, audience: String, storeId: oid, starts: Date, ends: Date, disabled: Boolean },
  [{ audience: 1, ends: 1 }],
);
export const Controls = define('PlatformControl', { _id: String, maintenance: Boolean, lastCheck: Date });
export const Ledger = define(
  'PlatformLedger',
  {
    key: { type: String, unique: true },
    returnCaseId: {type:String, select:false},
    source: String,
    mode: String,
    kind: String,
    amount: Number,
    at: Date,
    storeId: oid,
    userId: oid,
    plan: String,
    subscription: String,
    payment: String,
    reference: String,
    periodEnd: Date,
  },
  [
    { mode: 1, source: 1, at: 1 },
    { payment: 1, kind: 1 },
    { subscription: 1, at: -1 },
  ],
);
export const Incident = define(
  'PlatformIncident',
  {
    key: { type: String, unique: true },
    kind: String,
    reference: String,
    status: { type: String, default: 'open' },
    storeId: oid,
    attempts: Number,
  },
  [{ status: 1, createdAt: -1 }],
);
