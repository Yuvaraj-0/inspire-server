import { z } from 'zod';

const days = z.number().int().min(0).max(365);
const text = z
  .string()
  .trim()
  .max(600)
  .regex(/^[^<>\x00-\x08]*$/)
  .default('');
export const problemReasons = ['damaged', 'defective', 'wrong', 'missing'];
const shipping = z
  .object({
    payer: z.enum(['seller', 'customer', 'deduction']).default('seller'),
    fee: z
      .number()
      .min(0)
      .max(100000)
      .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-7)
      .default(0),
  })
  .strict()
  .refine((r) => (r.payer === 'deduction' ? r.fee > 0 : r.fee === 0))
  .prefault({});
export const returnSettings = z
  .object({
    configured: z.boolean().default(false),
    returns: days.default(0),
    exchanges: days.default(0),
    minimum: days.default(3),
    maximum: days.default(5),
    condition: text,
    packaging: text,
    contact: text,
    instructions: text,
    address: text,
    shipping: z
      .object(Object.fromEntries(['standard', ...problemReasons].map((k) => [k, shipping])))
      .strict()
      .prefault({}),
  })
  .strict()
  .refine((r) => r.minimum <= r.maximum && r.shipping.missing.payer === 'seller')
  .prefault({});

export const productRule = z
  .object({
    mode: z.enum(['inherit', 'both', 'returns', 'exchanges', 'final']),
    returns: days.min(1).optional(),
    exchanges: days.min(1).optional(),
  })
  .strict()
  .refine(
    (r) =>
      (!r.returns || ['both', 'returns'].includes(r.mode)) &&
      (!r.exchanges || ['both', 'exchanges'].includes(r.mode)),
  );

export function effective(policy, rule) {
  const mode = rule?.mode ?? 'inherit';
  const daysFor = (key) =>
    !policy?.configured || ![key, 'inherit', 'both'].includes(mode) ? 0 : (rule?.[key] ?? policy[key]);
  return { returns: daysFor('returns'), exchanges: daysFor('exchanges') };
}
