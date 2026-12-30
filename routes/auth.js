import {canMail,sendChallenge,redeem} from '../services/mail.js';
import {optOut} from '../services/jobs.js';
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import User from '../models/User.js';
import { issueTicket, exchangeTicket, mobileCallback } from '../services/mobileLogin.js';
import { protect, signToken } from '../middleware/auth.js';

const router = Router();

const CLIENT_URL = new URL(process.env.CLIENT_BASE_URL || 'http://localhost:8080').origin;
const callback = process.env.GOOGLE_CALLBACK_URL || 'http://localhost:3001/auth/google/callback';
const googleEnabled = !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET);
const cookie = { httpOnly: true, secure: callback.startsWith('https://'), sameSite: 'lax', path: '/auth/google/callback' };
const failed = CLIENT_URL + '/auth/callback?error=google_failed';
function throttle(limit) {
  return rateLimit({ windowMs: 15 * 60_000, limit, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Retry after the indicated delay.' } });
}

// ─── Setup Google Strategy ─────────────────────────────────────
if (googleEnabled) passport.use(new GoogleStrategy({
  clientID: process.env.GOOGLE_OAUTH_CLIENT_ID,
  clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  callbackURL: callback
},
async (accessToken, refreshToken, profile, done) => {
  try {
    const primary = profile.emails?.[0];
    if (primary?.verified !== true || !primary.value) return done(null, false);
    const email = primary.value.trim().toLowerCase();
    let user = await User.findOne({ googleId: profile.id }) || await User.findOne({ email });
    if (user) {
      if(user.suspended||user.platformRole&&!user.googleId)return done(null,false);
      if (user.googleId && user.googleId !== profile.id) return done(null, false);
      if (!user.googleId) {
        user.googleId = profile.id;
        await user.save();
      }
    } else {
      user = await User.create({
        email,
        googleId: profile.id,
        role: 'user'
      });
    }
    if (user.suspended) return done(null,false);
    if (!user.verifiedAt && user.email === email) { user.verifiedAt = new Date(); await user.save(); }
    done(null, user);
  } catch (err) {
    done(err, null);
  }
}));

// POST /auth/register
router.post('/register', throttle(5), async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || !email || email.length > 254 || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    if (typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== 'string' || (password.length < 6||Buffer.byteLength(password)>72))
      return res.status(400).json({ error: 'Enter a valid email and a password of at least six characters and at most 72 bytes' });
    const exists = await User.findOne({ email });
    if (exists) return res.status(409).json({ error: 'Email already registered' });
    const user = await User.create({ email, password, role: 'user' });
    const token = signToken(user._id,user.sessionVersion);
    res.status(201).json({ token, user: { id: user._id.toString(), email: user.email, role: user.role } });
  } catch (err) {
    res.status(500).json({ error: 'Account access failed' });
  }
});

// POST /auth/login
router.post('/login', throttle(12), async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || !email || email.length > 254 || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const user = await User.findOne({ email });
    if (user?.googleId && !user.password) {
      return res.status(401).json({ error: 'Use Continue with Google to sign in to this account' });
    }
    if (user?.suspended || !user?.password || !(await user.matchPassword(password))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const token = signToken(user._id, user.sessionVersion, 'password');
    res.json({ token, user: { id: user._id.toString(), email: user.email, role: user.role } });
  } catch (err) {
    res.status(500).json({ error: 'Account access failed' });
  }
});

router.get('/email/config',(req,res)=>res.json({available:canMail()}));
router.post('/email/request',throttle(5),async(req,res)=>{
 const {purpose,email}=req.body||{};
 if(!canMail())return res.status(503).json({error:'Email delivery is unavailable'});
 if(!['reset','verify'].includes(purpose)||typeof email!=='string'||email.length>254)return res.status(400).json({error:'Enter an email address'});
 const user=await User.findOne({email});
 res.status(202).json({ok:true});
 sendChallenge(user, purpose, !!process.env.PUBLIC_STOREFRONT_URL && req.get('origin') === process.env.PUBLIC_STOREFRONT_URL).catch(()=>console.error('Account mail delivery failed'));
});
router.post('/email/confirm',throttle(10),async(req,res)=>{
 if(req.body?.purpose==='unsubscribe')await optOut(req.body.token);
 else await redeem(req.body||{});
 res.json({ok:true});
});

router.get('/providers', (req, res) => res.json({ google: googleEnabled }));

router.get('/me', protect, (req, res) => {
  const { id, email, role } = req.user;
  res.json({ id, email, role });
});

router.post('/mobile/exchange', throttle(20), exchangeTicket);

router.get('/google', throttle(20), (req, res, next) => {
  // Bind the fixed callback destination to the random state and its HTTP-only cookie.
  const publicLogin = req.query.site === 'storefront' && !!process.env.PUBLIC_STOREFRONT_URL;
  if (!googleEnabled) return res.redirect(publicLogin ? process.env.PUBLIC_STOREFRONT_URL + '/auth/callback?error=google_failed' : failed);
  const challenge = req.query.mobile;
  if (challenge !== undefined && (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)))
    return res.status(400).json({ error: 'Invalid mobile sign-in request' });
  const state = (challenge ? 'mobile-' + challenge + '-' : publicLogin ? 'shop-' : '') + randomBytes(32).toString('hex');
  res.cookie('google_state', state, { ...cookie, maxAge: 10 * 60_000 });
  passport.authenticate('google', { scope: ['email', 'profile'], session: false, state })(req, res, next);
});

router.get('/google/callback', throttle(20), (req, res, next) => {
  const state = /(?:^|; )google_state=((?:shop-|mobile-[a-f0-9]{64}-)?[a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  res.clearCookie('google_state', cookie);
  if (!googleEnabled || !state || state !== req.query.state) return res.redirect(failed);
  const site = state.startsWith('shop-') ? process.env.PUBLIC_STOREFRONT_URL : CLIENT_URL;
  if (!site) return res.redirect(failed);
  passport.authenticate('google', { session: false }, (err, user) => {
    if (state.startsWith('mobile-')) {
      res.set('Cache-Control', 'no-store');
      if (err || !user) return res.redirect(mobileCallback + '?error=google_failed');
      return issueTicket(user, state.split('-')[1]).then(url => res.redirect(url)).catch(next);
    }
    if (err || !user) return res.redirect(site + '/auth/callback?error=google_failed');
    res.set('Cache-Control', 'no-store').redirect(site + '/auth/callback#token=' + signToken(user._id,user.sessionVersion));
  })(req, res, next);
});

export default router;
