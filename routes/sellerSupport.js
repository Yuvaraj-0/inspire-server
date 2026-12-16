import {Ticket} from '../platform/models.js';
import User from '../models/User.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { fail, planFor } from '../middleware/tenant.js';

function number(value = '') {
  const digits = value.replace(/[ ()-]/g, '').replace(/^\+/, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

export default function sellerSupport(deliver) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { tier: plan } = await planFor(req.store.ownerId);
    const email = z.string().trim().email().safeParse(process.env.SELLER_SUPPORT_EMAIL);
    const channels = { email: email.success ? email.data : null };
    if (plan === 'basic' || plan === 'premium') channels.whatsapp = number(process.env.SELLER_SUPPORT_WHATSAPP);
    const username = process.env.SELLER_SUPPORT_WHATSAPP_USERNAME?.trim().replace(/^@/, '');
    if (channels.whatsapp && username && /^[a-zA-Z0-9_.-]{1,40}$/.test(username))
      channels.whatsappUsername = username;
    if (plan === 'premium') channels.phone = number(process.env.SELLER_SUPPORT_PHONE);
    res.set('Cache-Control', 'private, no-store').json({ plan, channels });
  });

  // The admin inbox remains available even with no external contact configured.
  router.get('/tickets',async(req,res)=>{
    const tickets=await Ticket.find({ownerId:req.user._id,storeId:req.store._id}).sort({updatedAt:-1}).limit(10);
    res.set('Cache-Control','no-store').json(tickets.map(t=>({subject:t.subject,status:t.status,replies:t.thread.filter(m=>!m.internal).map(m=>m.body)})));
  });
  router.post(
    '/',
    rateLimit({
      windowMs: 15 * 60_000,
      limit: 10,
      keyGenerator: (req) => req.user.id,
      message: { error: 'Please wait a few minutes before sending another report.' },
      standardHeaders: 'draft-7',
      legacyHeaders: false,
    }),
    async (req, res) => {
      const input = z
        .object({ message: z.string().trim().min(1).max(1500) })
        .strict()
        .safeParse(req.body);
      if (!input.success) throw fail(400, 'Describe the issue in 1–1,500 characters.');
      await Ticket.create({storeId:req.store._id,ownerId:req.user._id,subject:input.data.message});
      if(!['staging','production'].includes(process.env.NODE_ENV)&&!await User.exists({platformRole:'owner'}))await deliver({
        firstName: 'Seller support',
        lastName: req.store.name,
        email: req.user.email,
        message: '/s/' + req.store.slug + ' — ' + input.data.message,
      });
      res.status(201).json({ success: true });
    },
  );
  return router;
}
