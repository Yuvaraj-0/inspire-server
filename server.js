import {presets, jobs} from './routes/designs.js';
import {sellerReturns} from './routes/returns.js';
// Load environment variables FIRST (must be before any import that reads process.env)
import 'dotenv/config';
import {mountLocalImages} from './config/localImages.js';
import {validateHost} from './config/release.js';
import {transactions} from './services/inventory.js';
import {background} from './services/jobs.js';
import { pushConfig } from './services/sellerPush.js';
import { marketingHooks } from './premium/audience.js';
import {randomUUID} from 'node:crypto';
import User from './models/User.js';
import platform,{maintenance,notices} from './platform/router.js';

import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';

// Routes
import authRoutes from './routes/auth.js';
import legacyProducts, { productRoutes } from './routes/products.js';
import categoryRoutes from './routes/categories.js';
import analyticsRoutes from './routes/analytics.js';
import cartRoutes from './routes/cart.js';
import checkoutRoutes from './routes/checkout.js';
import ordersRoutes, { orderRoutes } from './routes/orders.js';
import {seller} from './premium/index.js';
import publicStore from './routes/publicStore.js';
import { getGuide, updateGuide, chat, limitChat } from './routes/sellerGuide.js';
import { sellerOverview } from './routes/sellerOverview.js';
import sellerCategories from './routes/sellerCategories.js';
import sellerSupport from './routes/sellerSupport.js';
import sellerWebsite from './routes/sellerWebsite.js';
import billingRoutes, { billingWebhook } from './routes/billing.js';
import storeRoutes from './routes/store.js';

import passport from 'passport';
import helmet from 'helmet';
import { protect, adminOnly } from './middleware/auth.js';
import { fail, getMyStore } from './middleware/tenant.js';
import { pathToFileURL } from 'node:url';
export const app = express();
const PORT = process.env.PORT || 3001;
const MONGODB_URI = process.env.MONGODB_URI;

//GOOGLE OAUTH 
app.use(passport.initialize());
// ─── Middleware ────────────────────────────────────────────
const clientOrigin = new URL(process.env.CLIENT_BASE_URL || 'http://localhost:8080').origin;
if (['production','staging'].includes(process.env.NODE_ENV)) app.set('trust proxy', 'loopback');
app.use(helmet());
app.use((req,res,next)=>{
 req.traceId=randomUUID();
 res.set('X-Request-Id',req.traceId);
 if(['production','staging'].includes(process.env.NODE_ENV)){
 const start=Date.now();
 res.on('finish',()=>console.info(JSON.stringify({id:req.traceId,method:req.method,route:req.route?.path,status:res.statusCode,ms:Date.now()-start})));
 }
 next();
});
app.get('/health/live', (req, res) => {
  const revision = process.env.RENDER_GIT_COMMIT;
  if (process.env.NODE_ENV === 'staging' && /^[a-f0-9]{40}$/.test(revision)) {
    res.set('X-Release', revision.slice(0, 12));
  }
  res.json({ ok: true });
});
app.get('/health/ready', (_req, res) => {
  const ok = mongoose.connection.readyState === 1;
  // Optional push configuration must never take checkout offline.
  const status = process.env.NODE_ENV === 'staging' ? { ok, sellerPushConfigured: !!pushConfig() } : { ok };
  res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json(status);
});
// Signed provider callbacks and browser unsubscribe forms have their own origin.
app.use('/api/marketing', marketingHooks);
import { resolveDomain, storefrontOrigin } from './premium/identity.js';
app.use(cors((req, done) => {
  const origin = req.get('origin');
  if (!origin || origin === clientOrigin) return done(null, { origin: true, credentials: true });
  // Packaged seller apps use bearer authentication and never share browser cookies.
  const sellerApp = ['https://localhost', 'capacitor://localhost'].includes(origin);
  // The draft preview displays only currently visible public banners.
  if (sellerApp && ['GET', 'OPTIONS'].includes(req.method) &&
      /^\/api\/public\/[a-z0-9-]{3,30}\/premium\/campaigns$/.test(req.path))
    return done(null, { origin, credentials: false, methods: ['GET'], allowedHeaders: ['Content-Type', 'Authorization'] });
  if (sellerApp &&
      /^\/(?:auth\/(?:login|register|me|providers|email\/(?:config|request|confirm)|mobile\/exchange)$|api\/(?:seller|store|billing)(?:\/|$))/.test(req.path))
    return done(null, { origin, credentials: false, allowedHeaders: ['Content-Type', 'Authorization'] });
  // A seller domain only gets its public store. Authentication stays on the platform origin.
  storefrontOrigin(req, origin).then(ok => {
    if (!ok) return done(fail(403, 'Origin is not allowed'));
    if (origin === process.env.PUBLIC_STOREFRONT_URL)
      return done(null, { origin, credentials: false, allowedHeaders: ['Content-Type', 'Authorization','X-Design-Key'] });
    done(null, { origin, credentials: false, allowedHeaders: ['Content-Type','X-Design-Key'], methods: ['GET', 'POST'] });
  }).catch(() => done(fail(403, 'Store domain unavailable')));
}));
mountLocalImages(app);
import {merchantHook,partnerHook,removePartner} from './premium/payments.js';
import {partnerCallback,partnerStatus} from './premium/razorpayPartner.js';
app.get('/api/merchant/razorpay/callback',partnerCallback);
app.post('/api/merchant/razorpay/webhook',express.raw({type:'application/json'}),partnerHook);
app.post('/api/merchant/:storeId/webhook',express.raw({type:'application/json'}),merchantHook);
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), billingWebhook);
app.use(express.json());
if (process.env.NODE_ENV === 'development' && process.env.LOCAL_PREVIEW_LOGIN === 'true') {
  const { installPreviewLogin } = await import('./scripts/preview-login.mjs');
  installPreviewLogin(app);
}
app.use('/api/super-admin',platform);
app.use(maintenance);

// ─── Routes ───────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ message: 'Nextlevell API is running 🚀' });
});

app.use('/auth', authRoutes);

app.get('/api/domains/resolve/:host',resolveDomain);
app.use('/api/public', publicStore);
app.use('/api/billing', billingRoutes);
app.use('/api/store', storeRoutes);
import sellerPreferences from './routes/sellerPreferences.js';
app.use('/api/seller/preferences', protect, sellerPreferences);
// Store creation has its own guide before the seller owns a store.
app.get('/api/seller/guide', protect, getGuide);
app.post('/api/seller/guide/chat', protect, limitChat, chat);
app.use('/api/seller', protect, getMyStore, (req, res, next) => {
  if (['storeId', 'ownerId'].some(key => Object.hasOwn(req.query, key) || Object.hasOwn(req.body || {}, key))) {
    return res.status(400).json({ error: 'Store ownership is determined by your account' });
  }
  next();
});
app.get('/api/seller/announcements',notices('sellers'));
import mobileSeller from './routes/mobileSeller.js';
app.use('/api/seller/mobile', mobileSeller);
app.route('/api/seller/razorpay').get(partnerStatus).delete(removePartner);
app.use('/api/seller/premium',seller);
app.get('/api/seller/overview', sellerOverview);
app.put('/api/seller/guide', updateGuide);
app.use('/api/seller/website', sellerWebsite);
app.use('/api/seller/support', sellerSupport(deliverMessage));
app.use('/api/seller/categories', sellerCategories);
app.use('/api/seller/products', productRoutes());
app.use('/api/seller/personalization/presets',presets);
app.use('/api/seller/orders/:orderId/items/:lineId/design',jobs(true));
app.use('/api/seller/returns',sellerReturns);
app.use('/api/seller/orders', orderRoutes({ sellerDetails: true }));
app.use('/api/seller', (req, res) => res.status(404).json({ error: 'Seller route not found' }));
app.use('/products', legacyProducts);
app.use('/categories', categoryRoutes);
app.use('/analytics', analyticsRoutes);
app.use('/cart', cartRoutes);
app.use('/orders', ordersRoutes);
app.use('/', checkoutRoutes);

// ─── Contact Us & Live Notifications ───────────────────────
const ContactMessageSchema = new mongoose.Schema({
  firstName: { type: String, required: true },
  lastName: { type: String, required: true },
  email: { type: String, required: true },
  message: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});
const ContactMessage = mongoose.model('ContactMessage', ContactMessageSchema);

app.get('/contact/messages', protect, adminOnly, async (req, res) => {
  try {
    const messages = await ContactMessage.find(['staging','production'].includes(process.env.NODE_ENV)||await User.exists({platformRole:'owner'})?{firstName:{$ne:'Seller support'}}:{}).sort({ createdAt: -1 }).limit(100);
    res.json(messages);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

let adminClients = []; // SSE connected clients

app.get('/admin/notifications', protect, adminOnly, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const timer=setInterval(async()=>{
    const active=await User.exists({_id:req.user._id,role:'admin',suspended:{$ne:true},sessionVersion:req.user.sessionVersion||{$in:[0,null]}}).catch(()=>null);
    if(!active||req.sessionClaims.exp*1000<=Date.now())res.end();
  },10000);
  res.on('close',()=>clearInterval(timer));
  adminClients.push(res);
  res.on('close', () => { adminClients = adminClients.filter(client => client !== res); });
});

async function deliverMessage(fields) {
  const msg = await ContactMessage.create(fields);
  for (const client of adminClients) client.write(`data: ${JSON.stringify(msg)}\n\n`);
}

app.post('/contact', async (req, res) => {
  try {
    const { firstName, lastName, email, message } = req.body;
    if (!firstName || !lastName || !email || !message) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    await deliverMessage({ firstName, lastName, email, message });
    res.status(201).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send message' });
  }
});

app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.name === 'CastError' && err.path === '_id') return res.status(404).json({ error: 'Record not found' });
  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each photo must be 5 MB or smaller.' });
    const message = err.code === 'LIMIT_FILE_COUNT' ? 'Choose up to 20 photos per save.' : 'Invalid upload fields.';
    return res.status(400).json({error:message});
  }
  if (['ValidationError', 'CastError'].includes(err.name)) {
    return res.status(400).json({ error: 'Invalid request fields' });
  }
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ error: err.publicMessage || (status < 500 ? 'Invalid request' : 'Request failed') });
});

// ─── Connect & Start ─────────────────────────────────────
const startServer = async () => {
  if (!MONGODB_URI || !process.env.JWT_SECRET) {
    console.error('❌ MONGODB_URI and JWT_SECRET are required');
    process.exit(1);
  }

  try {
    validateHost();
    const hosted=['staging','production'].includes(process.env.NODE_ENV);
    console.log('⏳ Connecting to MongoDB...');
    await mongoose.connect(MONGODB_URI,hosted?{autoIndex:false,autoCreate:false}:{});
    if(hosted){
      if(mongoose.connection.name!==process.env.EXPECTED_DATABASE||!transactions())throw new Error('Unexpected database or topology');
      for(const model of Object.values(mongoose.models))await model.createIndexes();
    }
    console.log('✅ MongoDB connected successfully');

    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    background();
    const listener=app.listen(PORT, process.env.BIND_HOST||'127.0.0.1', () => {
      console.log('API listening on port '+PORT);
    });
    const shutdown=()=>{listener.close(async()=>{await mongoose.disconnect();process.exit(0)});for(const client of adminClients)client.end()};
    process.once('SIGTERM',shutdown);
    process.once('SIGINT',shutdown);
  } catch (error) {
    console.error('API startup failed. Verify database access and indexes.');
    process.exit(1);
  }
};

// Mongoose event listeners
mongoose.connection.on('disconnected', () => console.warn('⚠️  MongoDB disconnected'));
mongoose.connection.on('reconnected', () => console.log('🔄 MongoDB reconnected'));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
