import mongoose from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';
import { signToken } from '../middleware/auth.js';
import User from '../models/User.js';

// Only a single-use code crosses the OS URL handler. Redemption also needs
// the original app's random verifier. A copied callback cannot start a session.
export const mobileCallback = 'techvstoreseller://auth/google';
const digest = value => createHash('sha256').update(value).digest('hex');
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const Ticket = mongoose.model('SellerLoginTicket', new mongoose.Schema({
  _id: String, challenge: String, userId: mongoose.Schema.Types.ObjectId, version: Number,
  expiresAt: { type: Date, expires: 0 },
}));

export async function issueTicket(user, challenge) {
  if (!valid(challenge)) throw new Error('Invalid challenge');
  const code = randomBytes(32).toString('hex');
  await Ticket.create({ _id: digest(code), challenge, userId: user._id,
    version: user.sessionVersion, expiresAt: new Date(Date.now() + 90_000) });
  return mobileCallback + '?code=' + code;
}

export async function exchangeTicket(req, res) {
  const { code, verifier } = req.body || {};
  const invalid = () => res.status(401).json({ error: 'Sign-in expired. Please try Google again.' });
  res.set('Cache-Control', 'no-store');
  if (!valid(code) || !valid(verifier)) return invalid();
  const ticket = await Ticket.findOneAndDelete({
    _id: digest(code), challenge: digest(verifier), expiresAt: { $gt: new Date() },
  });
  if (!ticket) return invalid();
  const user = await User.findById(ticket.userId);
  if (!user || user.suspended || user.sessionVersion !== ticket.version) return invalid();
  res.json({ token: signToken(user._id, user.sessionVersion, 'google'),
    user: { id: user.id, role: user.role, email: user.email } });
}
