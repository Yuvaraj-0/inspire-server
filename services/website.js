import { capabilities } from '../config/plans.js';
import Product from '../models/Product.js';
import { WebsiteAsset, defaultTemplate, fonts, linkedCategory, templates, websiteSchema } from '../models/StoreContent.js';
import { fail } from '../middleware/tenant.js';

export function choicesFor(plan) {
  const { templateAccess } = capabilities(plan).features;
  return templateAccess === 'all' ? templates : templates.filter(t => templateAccess.includes(t.id));
}

function effectiveTemplate(content, choices) {
  return choices.find(t => t.id === content?.template)
    ?? choices.find(t => t.id === content?.fallbackTemplate)
    ?? choices.find(t => t.id === defaultTemplate);
}

export function publicWebsite(published, plan) {
  const content = websiteSchema.parse(published ?? {});
  const template = effectiveTemplate(content, choicesFor(plan));
  const { branding, announcement, hero, about, contact } = content;
  const labels = { ...content.labels };
  if (!contact.enabled) delete labels.contactIntro;
  if (!content.faq.enabled) delete labels.faqIntro;
  return {
    template, branding, labels,
    ...(plan==='premium'&&content.customShop.enabled&&{customShop:content.customShop}),
    ...(content.returns.configured && content.policies.returnPolicy.enabled && content.policies.returnPolicy.content && {returns:content.returns}),
    accents: hero.enabled ? { [template.id]: content.accents[template.id] } : {},

    homepage: {
      ...content.homepage,
      spotlightId: hero.enabled ? content.homepage.spotlightId : '',
      featuredProductIds: content.homepage.showFeaturedProducts ? content.homepage.featuredProductIds : [],
      featuredCategorySections: content.homepage.showCategories ? content.homepage.featuredCategorySections : [],
      promotionalBanners: content.homepage.showPromotionalBanners ? content.homepage.promotionalBanners : [],
    },
    socialLinks: content.socialLinks, seo: content.seo,
    faq: content.faq.enabled ? content.faq : null,
    policies: Object.fromEntries(Object.entries(content.policies).filter(([, page]) => page.enabled && page.content)),
    announcement: announcement.enabled ? announcement : null,
    hero: hero.enabled ? hero : null,
    about: about.enabled ? about : null,
    contact: contact.enabled ? contact : null,
  };
}

export function sellerWebsite(record, plan) {
  const content = websiteSchema.parse(record?.draft ?? {});
  const { fallbackTemplate, ...draft } = content;
  const choices = choicesFor(plan);
  draft.template = effectiveTemplate(content, choices).id;
  const usingFallback = draft.template !== content.template;
  return {
    ...(record?.published?.returns?.configured && {publishedReturns:record.published.returns}),
    plan, templates: choices, catalog: templates, fonts, usingFallback, draft,
    // Filters show every design included in a tier, including inherited ones.
    templateAccess: Object.fromEntries(['free', 'basic', 'premium'].map(tier =>
      [tier, choicesFor(tier).map(t => t.id)])),
    publishedTemplate: effectiveTemplate(record?.published, choices).id,
    retainedTemplate: usingFallback ? templates.find(t => t.id === content.template).name : undefined,
    revision: record?.revision ?? 0, updatedAt: record?.updatedAt ?? null,
    lastPublishedAt: record?.lastPublishedAt ?? null,
  };
}

// A partial draft updates only the submitted fields. Ordered lists are replaced as a unit.
function mergeFields(current, changes) {
  if (!current || typeof current !== 'object' || Array.isArray(current) ||
      !changes || typeof changes !== 'object' || Array.isArray(changes)) return changes;
  const merged = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (!Object.hasOwn(current, key)) throw fail(400, 'Unknown website field');
    merged[key] = mergeFields(current[key], value);
  }
  return merged;
}

export async function validateReferences(storeId, draft) {
  const { homepage, hero, branding, about, seo, announcement } = draft;
  const { featuredProductIds, featuredCategorySections, promotionalBanners } = homepage;
  const products = new Set(featuredProductIds);
  if (homepage.spotlightId) products.add(homepage.spotlightId);
  const categories = new Set(featuredCategorySections.map(item => item.category));
  for (const link of [hero.buttonLink, announcement.link, ...promotionalBanners.map(b => b.buttonLink)]) {
    if (link.startsWith('/products/')) products.add(link.split('/')[2]);
    const category = linkedCategory(link);
    if (category) categories.add(category);
  }
  const images = new Set([
    draft.customShop?.image, branding.favicon, hero.desktopImage, hero.mobileImage, about.image, seo.socialSharingImage,
    ...featuredCategorySections.map(item => item.image), ...promotionalBanners.map(item => item.image),
  ].filter(Boolean));
  if (products.size && await Product.countDocuments({ storeId, _id: { $in: [...products] } }) !== products.size) {
    throw fail(404, 'Product not found in this store');
  }
  if (categories.size) {
    const found = await Product.distinct('category', { storeId, category: { $in: [...categories] } });
    if (found.length !== categories.size) throw fail(404, 'Category not found in this store');
  }
  if (images.size && await WebsiteAsset.countDocuments({ storeId, url: { $in: [...images] } }) !== images.size) {
    throw fail(404, 'Website image not found in this store');
  }
}

export async function prepareDraft(storeId, record, plan, changes) {
  const current = sellerWebsite(record, plan);
  const parsed = websiteSchema.safeParse(mergeFields(current.draft, changes));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw fail(400, 'Invalid website field: ' + (issue.path.join('.') || 'draft'));
  }
  const draft = parsed.data;
  if(JSON.stringify(current.draft.customShop)!==JSON.stringify(draft.customShop)){
    if(plan!=='premium')throw fail(403,'Personalized products require Premium.');
    const ids=draft.customShop.productIds;
    if(ids.length&&await Product.countDocuments({storeId,_id:{$in:ids},hidden:{$ne:true},'personalization.mode':{$in:['required','optional']}})!==ids.length)
      throw fail(400,'Choose available personalized products from this store.');
  }
  if (!current.templates.some(t => t.id === draft.template)) {
    const basic = choicesFor('basic').some(t => t.id === draft.template);
    throw fail(402, basic ? 'This template requires Basic or Premium' : 'This template requires Premium');
  }
  // mergeFields rejects fallbackTemplate since it is never included in the editable draft.
  // Check the submitted choice first. Preserve both preferences through Premium → Basic → Free.
  if (current.usingFallback) {
    const fallback = plan === 'basic' ? draft.template : record.draft.fallbackTemplate;
    if (fallback) draft.fallbackTemplate = fallback;
    draft.template = record.draft.template;
  }
  if (Buffer.byteLength(JSON.stringify(draft)) > 96 * 1024) throw fail(413, 'Website content is too large');
  await validateReferences(storeId, draft);
  return draft;
}
