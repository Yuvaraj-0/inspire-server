import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';
import { Audit } from '../platform/models.js';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
const { values: v } = parseArgs({
  options: {
    user: { type: 'string' },
    environment: { type: 'string' },
    database: { type: 'string' },
    confirm: { type: 'string' },
    'reset-factor': { type: 'boolean' },
  },
});
try {
  if (
    !/^[a-f0-9]{24}$/.test(v.user || '') ||
    !v.environment ||
    !v.database ||
    v.environment !== process.env.NODE_ENV ||
    !process.env.MONGODB_URI
  )
    throw Error();
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  if (mongoose.connection.name !== v.database) throw Error();
  const user = await User.findById(v.user);
  const existing = await User.findOne({ platformRole: 'owner' });
  if (!user || user.suspended || (existing && existing.id !== v.user) || (!existing && v['reset-factor']))
    throw Error();
  if (existing && !v['reset-factor']) console.log('Already configured. No changes.');
  else if (!v.confirm)
    console.log('Dry run', v.environment, v.database, v.user, v['reset-factor'] ? 'Reset MFA' : 'Bootstrap owner');
  else {
    if (v.confirm !== v.user || !(process.env.PLATFORM_MFA_KEY?.length >= 32)) throw Error();
    await User.collection.createIndex(
      { platformRole: 1 },
      { unique: true, partialFilterExpression: { platformRole: 'owner' } },
    );
    const record = {
      actor: user._id,
      role: 'operator',
      requestId: randomUUID(),
      target: user.id,
      action: v['reset-factor'] ? 'reset-factor' : 'bootstrap',
    };
    await Audit.create({ ...record, outcome: 'requested' });
    const saved = await User.updateOne(
      { _id: user._id, suspended: { $ne: true }, platformRole: existing ? 'owner' : { $ne: 'owner' } },
      {
        $set: { platformRole: 'owner' },
        $inc: { sessionVersion: 1 },
        $unset: { platformFactor: 1, factorStep: 1, recoveryCodes: 1, accountChallenge: 1, challengeUntil: 1 },
      },
    );
    if (!saved.modifiedCount) throw Error();
    await Audit.create({ ...record, outcome: 'success' });
    console.log('Owner configured. Sign in again and enroll MFA.');
  }
} catch {
  console.error('Owner operation refused. Check target, active user, existing owner and operator configuration.');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
