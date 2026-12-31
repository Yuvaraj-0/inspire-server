import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { secure, authorize } from './access.js';
import { getVideos, saveVideo } from './guides.js';
import { getPlans, savePlan } from './plans.js';
import { mutate } from './actions.js';
import { listing } from './records.js';
import { report, exportReport } from './reports.js';
import { Controls, Notice } from './models.js';
import { fail } from '../middleware/tenant.js';
const router = Router();
router.use(protect);
secure(router);
router.get('/guides', authorize('guides'), getVideos);
router.post('/guides', authorize('guides'), saveVideo);
router.get('/plans', authorize('plans'), getPlans);
router.post('/plans', authorize('plans'), savePlan);
router.get('/records/:section', authorize(), listing);
router.post('/actions', mutate);
router.get('/report', authorize('revenue'), report);
router.get('/export', authorize('revenue'), exportReport);
export default router;
export function notices(audience) {
  return async (req, res) => {
    const now = new Date();
    const rows = await Notice.find({
      disabled: { $ne: true },
      audience: { $in: ['all', audience] },
      starts: { $lte: now },
      ends: { $gt: now },
      $or: [{ storeId: null }, { storeId: req.store._id }],
    })
      .select('body')
      .sort({ starts: -1 })
      .limit(3);
    res.set('Cache-Control', 'no-store').json(rows);
  };
}
export async function maintenance(req, res, next) {
  if (
    req.method !== 'GET' &&
    /^\/(?:api\/(?:public|seller|store|billing)|checkout)(?:\/|$)/.test(req.path) &&
    !req.path.includes('/confirm-payment/') &&
    (await Controls.exists({ _id: 'main', maintenance: true }))
  )
    throw fail(503, 'Maintenance in progress. Please retry later.');
  next();
}
