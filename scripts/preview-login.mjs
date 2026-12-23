// Only loaded by the loopback development API. No browser-supplied user IDs,
// email addresses, passwords or store identifiers are accepted here.
import User from '../models/User.js';
import Store from '../models/Store.js';
import { signToken } from '../middleware/auth.js';
import { fail } from '../middleware/tenant.js';

export function previewRequest(req, env = process.env, db = User.db) {
  return env.NODE_ENV === 'development' && env.LOCAL_PREVIEW_LOGIN === 'true' &&
    env.DOTENV_CONFIG_PATH === '.env.preview.local' && env.LOCAL_OWNER_PASSWORD_ONLY === 'true' &&
    !env.RENDER && !env.VERCEL && env.BIND_HOST === '127.0.0.1' && env.PORT === '3001' &&
    env.MONGODB_URI === 'mongodb://127.0.0.1:27288/inspire_preview' &&
    db.host === '127.0.0.1' && db.port === 27288 && db.name === 'inspire_preview' &&
    req.socket.remoteAddress === '127.0.0.1' && req.socket.localAddress === '127.0.0.1' &&
    req.get('host') === 'localhost:3001' && env.CLIENT_BASE_URL === 'http://localhost:8080' &&
    req.get('origin') === env.CLIENT_BASE_URL &&
    !Object.keys(req.headers).some(key => /^(forwarded$|via$|x-forwarded-|x-real-ip$|cf-)/i.test(key));
}

async function previewUser(admin) {
  const storeId = process.env.LOCAL_PREVIEW_STORE_ID;
  if (!admin && storeId) {
    const store = await Store.findOne({ _id: storeId, isActive: true, legacy: { $ne: true } }).select('ownerId');
    const seller = store && await User.findOne({
      _id: store.ownerId, role: 'user', suspended: { $ne: true }, platformRole: { $exists: false },
    });
    if (!seller) throw fail(409, 'The configured local preview store is unavailable.');
    return seller;
  }

  // Keep the operator separate from the seller. Never change an existing
  // account's credentials or permissions, even if the preview email is taken.
  const identity = admin
    ? { email: 'operator@preview.invalid', role: 'admin', platformRole: 'owner' }
    : { email: 'seller@preview.invalid', role: 'user' };
  try {
    return await User.findOneAndUpdate({
      ...identity, suspended: { $ne: true }, password: { $exists: false }, googleId: null,
      ...(!admin && { platformRole: { $exists: false } }),
    }, { $setOnInsert: { ...identity, createdAt: new Date() } },
    { upsert: true, new: true, timestamps: false, runValidators: true });
  } catch (error) {
    if (error.code === 11000) throw fail(409, 'Local preview account unavailable. Check the preview database.');
    throw error;
  }
}

export function installPreviewLogin(app) {
  app.locals.previewRequest = previewRequest;
  app.post('/auth/preview-session', async (req, res) => {
    if (!previewRequest(req)) throw fail(403, 'Local preview only');
    if (!req.is('application/json') || !['shop', 'admin'].includes(req.body?.workspace) ||
        Object.keys(req.body).length !== 1 || Object.keys(req.query).length) {
      throw fail(400, 'Choose a local preview workspace');
    }
    const user = await previewUser(req.body.workspace === 'admin');
    const token = signToken(user.id, user.sessionVersion, 'local-preview');
    res.set('Cache-Control', 'private, no-store').json({
      token, user: { id: user.id, email: user.email, role: user.role },
    });
  });
}
