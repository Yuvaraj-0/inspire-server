import mongoose from 'mongoose';
import { readFile } from 'node:fs/promises';
import { Incident, Controls } from '../platform/models.js';
import Order from '../models/Order.js';

const minute = 60000;
// The backup agent atomically replaces this read-only timestamp after a successful backup.
// An absent signal is always reported as unknown.
export async function backupState(file = process.env.BACKUP_MARKER_FILE) {
  if (!file) return 'Unmonitored';
  try {
    const value = (await readFile(file, 'utf8')).trim();
    const age = Date.now() - Date.parse(value);
    if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) || !(age >= 0)) return 'Invalid marker';
    return age > 26 * 60 * minute ? 'Overdue' : 'Recent';
  } catch {
    return 'Signal missing';
  }
}

async function checkSignal(key, kind, active) {
  if (!active) {
    await Incident.updateOne({ key, status: 'open' }, { $set: { status: 'resolved' } });
    return;
  }
  if (await Incident.exists({ key, status: 'open' })) return;
  const changed = await Incident.updateOne(
    { key },
    { $set: { kind, status: 'open', reference: key } },
    { upsert: true },
  );
  if (changed.upsertedCount || changed.modifiedCount) console.warn(JSON.stringify({ level: 'warn', event: kind }));
}

export async function checkOperations() {
  const now = new Date();
  const staleOrder = await Order.exists({
    status: { $in: ['pending', 'processing', 'paid'] },
    testPayment: { $ne: true },
    updatedAt: { $lt: new Date(+now - 48 * 60 * minute) },
  }).maxTimeMS(5000);
  const backup = await backupState();
  const stuckMail = await mongoose.models.Recovery.exists({
    state: { $in: ['sending', 'delivery-review'] },
    updatedAt: { $lt: new Date(+now - 15 * minute) },
  }).maxTimeMS(5000);
  await checkSignal('backup', 'backup-signal', backup !== 'Recent');
  await checkSignal('orders', 'orders-over-48h', !!staleOrder);
  await checkSignal('reminders', 'delivery-review', !!stuckMail);
  await Controls.updateOne({ _id: 'main' }, { $set: { lastCheck: now } }, { upsert: true });
}
