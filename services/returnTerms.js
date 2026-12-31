import { createHash } from 'node:crypto';
import StoreContent from '../models/StoreContent.js';
import { effective, returnSettings } from '../models/ReturnPolicy.js';
import { fail } from '../middleware/tenant.js';

export function guestProof(body, user) {
  if (user || body.returnProof === undefined) return {};
  if (typeof body.returnProof !== 'string' || !/^[a-f0-9]{64}$/.test(body.returnProof))
    throw fail(400, 'Invalid private return key');
  return { returnAuth: { digest: body.returnProof, expires: new Date(Date.now() + 400 * 86400000) } };
}
export async function termsAtCheckout(storeId, lines) {
  const content = await StoreContent.findOne({ storeId })
    .select('published.returns published.policies.returnPolicy lastPublishedAt')
    .lean();
  const page = content?.published?.policies?.returnPolicy;
  const settings = returnSettings.parse(content?.published?.returns);
  const visible = page?.enabled && page.content;
  const policy = visible && settings.configured ? settings : null;
  return {
    version: content?.lastPublishedAt?.toISOString() ?? 'unpublished',
    text: visible ? page.content : '',
    policy,
    lines: lines.map(({ rule, ...line }) => ({ ...line, ...effective(policy, rule) })),
  };
}
export const hashKey = (key) => createHash('sha256').update(key).digest('hex');
export const paise = (n) => Math.round(n * 100);
const day = 86400000,
  offset = 330 * 60000;
// All stores use Indian civil time. The day after delivery is day one.
export function deadline(start, days, business = false) {
  if (!start) return null;
  let n = Math.floor((+new Date(start) + offset) / day);
  for (let i = 0; i < days;) {
    n++;
    if (!business || ![0, 6].includes(new Date(n * day).getUTCDay())) i++;
  }
  return new Date((n + 1) * day - offset - 1);
}
export function amounts(order) {
  const lines = order.items.map((item) => {
    const term = order.returnTerms?.lines.find((l) => l.lineId === String(item._id));
    const gross = paise(item.lineAmount ?? item.price * item.quantity);
    return { gross, eligible: term?.eligible !== false, term };
  });
  const base = lines.reduce((sum, l) => sum + (l.eligible ? l.gross : 0), 0);
  const discount = lines.reduce((sum, l) => sum + l.gross, 0) - paise(order.totalAmount);
  if (
    !Number.isSafeInteger(discount) ||
    discount < 0 ||
    discount > base ||
    lines.some((l) => !Number.isSafeInteger(l.gross) || l.gross < 0)
  )
    return lines.map((l) => ({ ...l, value: null }));
  let used = 0,
    allocated = 0;
  return lines.map((l) => {
    if (l.eligible) used += l.gross;
    const next = base ? Number((BigInt(discount) * BigInt(used)) / BigInt(base)) : 0;
    const value = l.gross - (next - allocated);
    allocated = next;
    return { ...l, value };
  });
}
