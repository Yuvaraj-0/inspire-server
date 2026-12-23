import {randomUUID} from 'node:crypto';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';

const JWT_SECRET = process.env.JWT_SECRET;

// Generate a signed JWT
export function signToken(userId, version = 0, authMethod) {
  return jwt.sign({ id: userId, version, authMethod }, JWT_SECRET, { expiresIn: '7d', jwtid:randomUUID() });
}

// Protect route – attach req.user
export async function protect(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  let decoded;
  try {
    decoded = jwt.verify(header.split(' ')[1], JWT_SECRET,{algorithms:['HS256']});
    if (!decoded.id || decoded.aud) throw new Error();
    if (decoded.authMethod === 'local-preview') {
      if (!req.app.locals.previewRequest?.(req)) throw new Error();
      req.localPreview = true;
    }
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
  // A failed database lookup must not invalidate a valid sign-in.
  const user = await User.findById(decoded.id).select('-password');
  if (!user) return res.status(401).json({ error: 'User not found' });
  if (user.suspended || (decoded.version ?? 0) !== user.sessionVersion) return res.status(401).json({error:'Session expired'});
  req.sessionClaims = decoded;
  req.user = user;
  next();
}

// Only an absent credential is a guest. Never silently downgrade an expired session.
export function optionalAuth(req, res, next) {
  return req.get('authorization') === undefined ? next() : protect(req, res, next);
}

// Admin-only guard
export function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}
