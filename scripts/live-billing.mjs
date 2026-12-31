// Operator-only. Never import the application, its .env, or a database here.
import { readFile, writeFile, rename, open, unlink, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parse } from 'dotenv';
import Razorpay from 'razorpay';
import { plans } from '../config/plans.js';

const file = new URL('../.env.razorpay-live.local', import.meta.url);
const offers = [
  { ...plans.basic, field: 'RAZOR_BASIC_PLAN_ID' },
  { ...plans.premium, field: 'RAZOR_PREMIUM_PLAN_ID' },
];
const planId = /^plan_[A-Za-z0-9]{1,80}$/;
class SetupError extends Error {}
export function validateSettings(env) {
  const invalid = [];
  if (!/^rzp_live_[A-Za-z0-9]+$/.test(env.RAZOR_LIVE_KEY_ID || '')) invalid.push('RAZOR_LIVE_KEY_ID');
  if (!/^\S{16,}$/.test(env.RAZOR_LIVE_SECRET || '')) invalid.push('RAZOR_LIVE_SECRET');
  if (!/^(?:acc_)?[A-Za-z0-9]{8,40}$/.test(env.RAZOR_LIVE_ACCOUNT || '')) invalid.push('RAZOR_LIVE_ACCOUNT');
  if (!/^\S{16,}$/.test(env.RAZOR_LIVE_WEBHOOK_SECRET || '') ||
      env.RAZOR_LIVE_SECRET === env.RAZOR_LIVE_WEBHOOK_SECRET) invalid.push('RAZOR_LIVE_WEBHOOK_SECRET');
  for (const { field } of offers) if (env[field] && !planId.test(env[field])) invalid.push(field);
  if (invalid.length) throw new SetupError('Missing or invalid settings in .env.razorpay-live.local — ' + invalid.join(', '));
  if (env.RAZOR_BASIC_PLAN_ID && env.RAZOR_BASIC_PLAN_ID === env.RAZOR_PREMIUM_PLAN_ID)
    throw new SetupError('Basic and Premium must use distinct live plans.');
}

const matches = (plan, offer) => planId.test(plan?.id) && plan.period === 'monthly' && plan.interval === 1 &&
  plan.item?.active !== false && plan.item?.currency === 'INR' && plan.item.amount === offer.price * 100;

async function discover(api, offers) {
  const found = new Map();
  if (!offers.length) return found;
  for (let skip = 0; ; skip += 100) {
    const { items } = await api.all({ count: 100, skip });
    if (!Array.isArray(items)) throw new SetupError('Could not list existing live plans.');
    for (const offer of offers) {
      for (const item of items) {
        // Another website on this merchant account may charge the same price.
        if (!matches(item, offer) || (item.item.name !== 'TechVStore ' + offer.name &&
            item.notes?.techvstore_offer !== offer.id)) continue;
        if (found.has(offer.id) && found.get(offer.id) !== item.id)
          throw new SetupError('Multiple matching ' + offer.name + ' plans. Set ' + offer.field + ' explicitly.');
        found.set(offer.id, item.id);
      }
    }
    if (items.length < 100) return found;
  }
}

export async function preparePlans(api, env, apply = false, save = async () => {}) {
  validateSettings(env);
  const ids = await discover(api, offers.filter(offer => !env[offer.field]));
  const verify = async (id, offer) => {
    if (!planId.test(id)) throw new SetupError('Invalid Razorpay plan ID.');
    const plan = await api.fetch(id);
    if (plan.id !== id || !matches(plan, offer))
      throw new SetupError(offer.name + ' must be an active monthly INR plan at ₹' + offer.price + '.');
  };
  // Check both existing IDs before making any requests that create a plan.
  for (const offer of offers) {
    const id = env[offer.field] || ids.get(offer.id);
    if (id) {
      await verify(id, offer);
      ids.set(offer.id, id);
    }
  }
  const results = [];
  for (const offer of offers) {
    let id = ids.get(offer.id);
    const status = id ? 'verified' : apply ? 'created and verified' : 'missing';
    if (!id && apply) {
      const created = await api.create({
        period: 'monthly', interval: 1,
        item: { name: 'TechVStore ' + offer.name, amount: offer.price * 100, currency: 'INR' },
        notes: { techvstore_offer: offer.id },
      });
      id = created.id;
      await verify(id, offer);
    }
    if (apply && !env[offer.field]) await save(offer.field, id);
    results.push(offer.name + ' ₹' + offer.price + '/month — ' + status);
  }
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['--apply', '--check'].includes(args[0])))
    throw new SetupError('Use --check or --apply.');
  const apply = args[0] === '--apply';
  const stat = await lstat(file);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new SetupError('Keep the private file owner-only (0600).');
  let source = await readFile(file, 'utf8');
  const env = parse(source);
  validateSettings(env);
  const { plans: api } = new Razorpay({ key_id: env.RAZOR_LIVE_KEY_ID, key_secret: env.RAZOR_LIVE_SECRET });
  const lock = new URL(file.href + '.lock');
  const handle = apply ? await open(lock, 'wx', 0o600) : undefined;
  try {
    const save = async (field, id) => {
      if (source !== await readFile(file, 'utf8')) throw new SetupError('Private settings changed. Run the check again.');
      const pattern = new RegExp('^' + field + '=.*$', 'm');
      const line = field + '=' + id;
      const updated = pattern.test(source) ? source.replace(pattern, line) : source + '\n' + line + '\n';
      if (parse(updated)[field] !== id) throw new SetupError('Check for duplicate plan settings.');
      const temp = new URL(file.href + '.' + randomUUID());
      await writeFile(temp, updated, { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
      source = updated;
    };
    for (const message of await preparePlans(api, env, apply, save)) console.log(message);
    console.log(apply ? 'Verified IDs saved privately. No subscriptions or charges created.' : 'Read-only check. No changes made.');
  } finally {
    if (handle) { await handle.close(); await unlink(lock); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Raw provider errors may contain HTTP authorization and merchant data.
    console.error(error instanceof SetupError ? error.message :
      error.code === 'EEXIST' ? 'A setup run is already in progress.' :
      error.code === 'ENOENT' ? 'Private setup file not found.' :
      [401, 403].includes(error.statusCode) ? 'Check the live merchant credentials and Subscriptions access.' :
      'Could not verify the live plans. Check connectivity and the Razorpay dashboard before retrying.');
    process.exitCode = 1;
  });
}
