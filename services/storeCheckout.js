import { termsAtCheckout } from './returnTerms.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fail } from '../middleware/tenant.js';
import { priceItems } from './priceItems.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = max => z.string().trim().max(max).regex(/^[^<>\x00-\x08\x0B-\x0C\x0E-\x1F]*$/);
const required = max => text(max).min(1);
const phone = text(32).refine(value =>
  /^\+?[0-9 ()-]+$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, '')),
  'Enter a valid phone number');

export const delivery = z.object({
  name: required(120),
  phone,
  email: text(254).email(),
  address: required(1000),
  city: required(100),
  state: required(100),
  pincode: text(6).regex(/^[1-9]\d{5}$/),
  phone2: z.union([z.literal(''), phone]).default(''),
  landmark: text(200).default(''),
  deliveryInstructions: text(500).default(''),
}).strict();

// A one-order opt-in. Never extend the reusable address-book schema with GPS data.
const orderDelivery = delivery.extend({
  deliveryPin: z.object({
    consent: z.literal(true),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracy: z.number().finite().positive().max(200),
  }).strict().optional(),
});

const messages = {
  name: 'Enter your full name', phone: 'Enter a valid phone number', email: 'Enter a valid email address',
  address: 'Enter the delivery address', city: 'Enter your city', state: 'Enter your state',
  pincode: 'Enter a valid six-digit PIN code', phone2: 'Enter a valid alternative phone number',
  landmark: 'Enter a valid landmark', deliveryInstructions: 'Enter valid delivery instructions',
  deliveryPin: 'Confirm a valid delivery pin or turn off location sharing.',
};

const whatsappDelivery = orderDelivery.extend({
  email: z.union([z.literal(''), delivery.shape.email]).default(''),
  phone2: phone,
});

export function checkoutFields(input, lines, userId, viaWhatsApp = false) {
  const result = (viaWhatsApp ? whatsappDelivery : orderDelivery).safeParse(input);
  if (!result.success) throw fail(400, messages[result.error.issues[0].path[0]] || 'Invalid delivery details');
  const { name, phone, email, address, city, state, pincode, phone2, landmark, deliveryInstructions } = result.data;
  const customer = { name, phone, ...(email && { email, normalizedEmail: email.toLowerCase() }) };
  const destination = { name, phone1: phone, address, city, state, pincode, phone2, landmark, deliveryInstructions };
  const pin = result.data.deliveryPin;
  const fingerprint = [destination, customer.normalizedEmail, lines, userId];
  if (pin) fingerprint.push(pin);
  if (viaWhatsApp) fingerprint.push('whatsapp');
  return {
    ...(viaWhatsApp && { viaWhatsApp: true }),
    customer, address: destination, userId, checkoutType: userId ? 'authenticated' : 'guest',
    ...(pin && { deliveryPin: { ...pin, consentedAt: new Date() } }),
    requestHash: digest(fingerprint),
  };
}

// Only recognize a three-field request when replaying an already saved pre-10.1 order.
export function matchesLegacyRequest(input, lines, hash) {
  if (!input || Object.keys(input).length !== 3 ||
      !['name','phone','address'].every(key => typeof input[key] === 'string')) return false;
  const address = { name: input.name.trim(), phone1: input.phone.trim(), address: input.address.trim() };
  return digest([address, lines]) === hash;
}

export async function checkoutQuote(lines, storeId,req) {
  const terms = [];
  const items = await priceItems(lines, storeId, { checkStock: true, terms,req });
  const returnTerms = await termsAtCheckout(storeId, terms);
  let cents = 0;
  for (const item of items) {
    const amount = Math.round(item.price * 100) * item.quantity;
    cents += amount;
    item.lineAmount = amount / 100;
  }
  if (!Number.isSafeInteger(cents) || cents < 0) throw fail(400, 'Invalid order total');
  const fingerprint=returnTerms.policy||returnTerms.text ? [storeId, items, returnTerms] : [storeId, items];
  if(items.some(i=>i.designId))fingerprint.push(items.map(i=>i.designDigest));
  return {items,returnTerms,totalAmount:cents/100,quoteId:digest(fingerprint)};
}
