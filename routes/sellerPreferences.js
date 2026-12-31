import { Router } from 'express';
import User from '../models/User.js';

const router = Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// The assistant also helps new sellers before they create a store.
router.get('/', async (req, res) => {
  const account = await User.findById(req.user._id).select('sellerHelpEnabled').lean();
  res.json({ helpBot: account?.sellerHelpEnabled !== false });
});

router.put('/', async (req, res) => {
  const body = req.body;
  if (typeof body?.helpBot !== 'boolean' || Object.keys(body).length !== 1 || Object.keys(req.query).length)
    return res.status(400).json({ error: 'Choose whether to show the seller assistant.' });
  const result = await User.updateOne({ _id: req.user._id }, { $set: { sellerHelpEnabled: body.helpBot } });
  if (!result.matchedCount) return res.status(401).json({ error: 'Sign in again to save this preference.' });
  res.json({ helpBot: body.helpBot });
});

export default router;
