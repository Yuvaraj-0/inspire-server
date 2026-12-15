import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requirePremium } from './core.js';
import { reviews } from './reviews.js';
import { campaigns } from './campaigns.js';
import { coupons } from './coupons.js';
import { payments } from './payments.js';
import { wishlist } from './wishlist.js';
import { identity } from './identity.js';
import { studio } from './ai.js';
import { reports } from './analytics.js';
import { customers } from './customers.js';
import { broadcasts } from './broadcasts.js';
export const shop = Router(),
  seller = Router();
for (const router of [shop, seller]) {
  router.use(requirePremium);
  router.use(
    rateLimit({
      windowMs: 60000,
      limit: 90,
      skip: (req) => req.method === 'GET',
      message: { error: 'Please wait a minute before retrying' },
    }),
  );
}
reviews(shop, seller);
campaigns(shop, seller);
coupons(seller);
payments(shop, seller);
wishlist(shop);
identity(seller);
studio(seller);
reports(seller);
customers(shop, seller);
broadcasts(seller);
for (const router of [shop, seller])
  router.use((err, req, res, next) => {
    if (err.code === 11000) return res.status(409).json({ error: 'Already exists. Refresh and try again.' });
    next(err);
  });
