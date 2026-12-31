// Commercial defaults in INR. Only shipped capabilities belong in features.
const free = {
  id: 'free', name: 'Free', price: 0, productLimit: 10,
  features: { templateAccess: ['orbit'], whatsappOrdering: true },
};
const basic = {
  id: 'basic', name: 'Basic', price: 299, productLimit: 100,
  features: { ...free.features, templateAccess: ['orbit', 'eclipse', 'prism', 'relay', 'haven', 'filigree'], whatsappOrdering: true },
};
const premium = {
  ...basic, id: 'premium', name: 'Premium', price: 699, productLimit: null,
  features: { ...basic.features, templateAccess: 'all', premiumTools: true, personalizedProducts: true },
};

export const plans = { free, basic, premium };
export const planIds = Object.keys(plans);
export const isPlan = value => typeof value === 'string' && Object.hasOwn(plans, value);

export function capabilities(id) {
  const entry = isPlan(id) ? plans[id] : free;
  return { plan: entry.id, limit: entry.productLimit, features: entry.features };
}

// A Premium entitlement also needs a matched, reconciled provider attempt.
export function subscriptionPlan(subscription) {
  if(subscription?.status!=='active'||!(subscription.currentPeriodEnd>new Date()))return 'free';
  if(subscription.plan==='premium'&&subscription.razorpaySubId&&subscription.requestedTier==='premium'&&subscription.verifiedPremium)return 'premium';
  if (!isPlan(subscription.plan) && subscription.razorpaySubId && subscription.verifiedPlan &&
      subscription.providerPlanId && subscription.requestedTier === subscription.plan)
    return subscription.plan;
  return subscription.plan==='basic'?'basic':'free';
}
