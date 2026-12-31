import { z } from 'zod';
import { rateLimit } from 'express-rate-limit';
import { developmentPlansEnabled, fail } from '../middleware/tenant.js';
import { model, scope, read, text } from './core.js';
import { analytics, period } from './analytics.js';
const History = model('StudioDraft', { tool: String, output: String, day: String, slot: Number }, [
  { day: 1, slot: 1 },
]);
const fields = z
  .object({
    tool: z.enum(['Product', 'Marketing', 'Store', 'SEO', 'Insights']),
    language: z.enum(['English', 'Tamil']),
    tone: z.enum(['Warm', 'Elegant', 'Bold']),
    prompt: text(500),
    name: text(),
    category: text(),
    material: text(),
    color: text(),
    size: text(),
    features: text(300),
    audience: text(),
    version: z.number().int().min(0).max(9999),
  })
  .strict();
export const dailyAiLimit = () => Math.max(1, Math.min(500, Math.floor(+process.env.AI_DAILY_LIMIT || 30)));
const day = () => new Date().toISOString().slice(0, 10);
async function sample(i, req) {
  const tamil = i.language === 'Tamil';
  const t = (a, b) => (tamil ? b : a);
  const name = i.name || req.store.name;
  const detail = [i.material, i.color, i.size, i.features, i.category, i.prompt].filter(Boolean).join(' · ');
  const voice = {
    Warm: t('Meet', 'அறிமுகம்'),
    Elegant: t('Discover', 'கண்டறியுங்கள்'),
    Bold: t('Make it yours', 'உங்களுக்காக'),
  }[i.tone];
  const title = i.version % 2 ? name + ' — ' + voice : voice + ' ' + name;
  const body = title + '! ' + detail + (i.audience ? t(' · Made for ', ' · இவர்களுக்காக ') + i.audience : '');
  const seo = [
    t('SEO title', 'தலைப்பு') + ' · ' + name + ' | ' + req.store.name,
    t('Meta description', 'விளக்கம்') + ' · ' + body.slice(0, 150),
    t('Keywords', 'தேடல் சொற்கள்') + ' · ' + [name, i.category, i.material, i.color].filter(Boolean).join(', '),
  ];
  if (i.tool === 'Product')
    return [
      name,
      title,
      body,
      ...detail
        .split(' · ')
        .filter(Boolean)
        .map((s) => '• ' + s),
      ...seo,
    ];
  if (i.tool === 'SEO')
    return [
      ...seo,
      t('Image alt text', 'பட விளக்கம்') + ' · ' + [name, i.color, i.material].filter(Boolean).join(' '),
      t('Include the category in your product title.', 'தலைப்பில் வகையைச் சேர்க்கவும்.'),
    ];
  if (i.tool === 'Marketing')
    return [
      'Instagram · ' + body + ' ✨',
      'Facebook · ' + body + ' ' + t('Explore our collection', 'தொகுப்பைக் காணுங்கள்'),
      'WhatsApp · ' + title + ' ' + t('Message us for details.', 'விவரங்களுக்கு செய்தி அனுப்புங்கள்.'),
      t('Festival picks', 'பண்டிகைத் தேர்வுகள்') + ' · ' + name,
      t('Banner', 'பதாகை') + ' · ' + title,
      t('Subject', 'பொருள்') + ' · ' + name + ' ' + t('has arrived', 'வந்துவிட்டது'),
      t('New launch', 'புதிய அறிமுகம்') + ' · ' + body,
    ];
  if (i.tool === 'Store')
    return [
      title,
      body,
      t('About us', 'எங்களைப் பற்றி') + ' · ' + req.store.name + ' — ' + detail,
      t('Our story begins with', 'எங்கள் கதை தொடங்குவது') + ' ' + name,
      t('Tagline', 'குறிக்கோள்') + ' · ' + title,
      t(
        'FAQ · Can I order without signing in? Yes, use guest checkout.',
        'கேள்வி · உள்நுழையாமல் வாங்கலாமா? ஆம், விருந்தினராக வாங்கலாம்.',
      ),
    ];
  const a = await analytics(req, period({}));
  return [
    t('Last 30 days', 'கடந்த 30 நாட்கள்'),
    t('Gross sales', 'மொத்த விற்பனை') + ' ₹' + a.gross + t(' vs prior ₹', ' முந்தைய காலம் ₹') + a.previous,
    t('Confirmed payments', 'உறுதிசெய்யப்பட்ட வருவாய்') + ' ₹' + a.paid + ' / ₹' + a.previousRevenue,
    a.products.length
      ? t('Feature your best seller', 'முன்னணி பொருளைக் காட்டுங்கள்') +
        ' · ' +
        a.products[0].name +
        ' × ' +
        a.products[0].units
      : t('No completed sales data yet', 'விற்பனைத் தரவு இல்லை'),
    a.low.length
      ? t('Check low stock', 'குறைந்த இருப்பைச் சரிபார்க்கவும்') + ' · ' + a.low.slice(0, 5).join(', ')
      : '',
    a.slow.length
      ? t('Review listings with no sales', 'விற்பனையில்லாத பொருட்களைப் பாருங்கள்') +
        ' · ' +
        a.slow.slice(0, 5).join(', ')
      : '',
  ];
}
export function aiEnabled(){
 return developmentPlansEnabled()||providerEnabled();
}
async function generate(input,req){
 if(developmentPlansEnabled()||input.tool==='Insights')return (await sample(input,req)).filter(Boolean).join('\n');
 if(/(?:@|\b\d{9,}\b|https?:\/\/)/i.test(JSON.stringify(input)))throw fail(400,'Remove contact details and links from this prompt');
 return requestText('Write plain text storefront copy in the requested language and tone using only the supplied product facts. Do not add prices, links or unverified claims.', input);
}
export function providerEnabled(){
 return !!(process.env.AI_ENABLED==='true'&&process.env.OPENAI_API_KEY&&process.env.OPENAI_MODEL);
}
export async function requestText(instructions, input){
 const response=await fetch('https://api.openai.com/v1/responses',{method:'POST',signal:AbortSignal.timeout(18000),
 headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.OPENAI_API_KEY},
 body:JSON.stringify({model:process.env.OPENAI_MODEL,store:false,max_output_tokens:600,
 instructions,
 input:JSON.stringify(input)})});
 if(!response.ok)throw fail(503,'Writing service unavailable');
 const result=await response.json();
 return result.output?.flatMap(o=>o.content||[]).filter(p=>p.type==='output_text').map(p=>p.text).join('\n')||'';
}
export function studio(seller) {
  seller.get('/ai', async (req, res) =>
    res.json({
      preview: developmentPlansEnabled(), enabled:aiEnabled(),
      limit: dailyAiLimit(),
      used: await History.countDocuments({ ...scope(req), day: day() }),
      rows: await History.find({...scope(req),output:{$exists:true}}).sort({ createdAt: -1 }).limit(30),
    }),
  );
  seller.post(
    '/ai',
    rateLimit({ windowMs: 60000, limit: 12, message: { error: 'Try again in one minute' } }),
    async (req, res) => {
      if(!aiEnabled())throw fail(503,'No AI provider enabled');
      const input=read(fields,req.body);
      const filter={...scope(req),day:day()};
      for(let slot=0;slot<dailyAiLimit();slot++){
        let draft;
        try{draft=await History.create({...filter,slot,tool:input.tool})}
        catch(err){if(err.code===11000)continue;throw err}
        try{
          draft.output=read(text(8000).min(1),await generate(input,req));
          return res.json(await draft.save());
        }catch(err){
          if(err.status===400)await History.deleteOne({...filter,_id:draft.id});
          throw err.status?err:fail(503,'Writing service unavailable');
        }
      }
      throw fail(429, 'Daily generation limit reached');
    },
  );
}
