import { returnSettings } from './ReturnPolicy.js';
import { localImageUrl } from '../config/localImages.js';
import mongoose from 'mongoose';
import { z } from 'zod';

// The layout is fixed by the template. Empty branding fields inherit its palette.
export const templates = [
  {
    id: 'orbit', name: 'Orbit', layout: 'split', primaryColor: '#3D44D9',
    secondaryColor: '#D6FAFF', backgroundColor: '#F7FAFF', textColor: '#10182B',
    headingFont: 'DM Sans', bodyFont: 'DM Sans',
  },
  {
    id: 'eclipse', name: 'Eclipse', layout: 'immersive', primaryColor: '#87FCE6',
    secondaryColor: '#212846', backgroundColor: '#090C17', textColor: '#F5F7FF',
    headingFont: 'Space Grotesk', bodyFont: 'DM Sans',
  },
  {
    id: 'prism', name: 'Prism', layout: 'editorial', primaryColor: '#6825BC',
    secondaryColor: '#F9DAEA', backgroundColor: '#FCF8FF', textColor: '#201531',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'relay', name: 'Relay', layout: 'circuit', primaryColor: '#4E27CA',
    secondaryColor: '#CEFB68', backgroundColor: '#F6F7F8', textColor: '#141619',
    headingFont: 'Space Grotesk', bodyFont: 'DM Sans',
  },
  {
    id: 'haven', name: 'Haven', layout: 'homestead', primaryColor: '#503C2F',
    secondaryColor: '#E4DCCA', backgroundColor: '#F9F7F1', textColor: '#35332F',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'filigree', name: 'Filigree', layout: 'cameo', primaryColor: '#6D472D',
    secondaryColor: '#EEE3D8', backgroundColor: '#FFFCF8', textColor: '#29221C',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'aurelia', name: 'Aurelia', layout: 'boutique', primaryColor: '#976B2D',
    secondaryColor: '#ECDDC4', backgroundColor: '#FFFCF4', textColor: '#241F18',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'nexus', name: 'Nexus', layout: 'bento', primaryColor: '#A99BFF',
    secondaryColor: '#202B52', backgroundColor: '#080F24', textColor: '#EFF9FF',
    headingFont: 'Space Grotesk', bodyFont: 'Space Grotesk',
  },
  {
    id: 'bloom', name: 'Bloom', layout: 'petal', primaryColor: '#9B3862',
    secondaryColor: '#F3E4FF', backgroundColor: '#FFF9F5', textColor: '#542843',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'terra', name: 'Terra', layout: 'organic', primaryColor: '#414E30',
    secondaryColor: '#EADABC', backgroundColor: '#FAF6EA', textColor: '#302F20',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'velocity', name: 'Velocity', layout: 'sport', primaryColor: '#C8FF00',
    secondaryColor: '#FF6A23', backgroundColor: '#0A0A0A', textColor: '#FFFFFF',
    headingFont: 'system-ui', bodyFont: 'DM Sans',
  },
  {
    id: 'maison', name: 'Maison', layout: 'architectural', primaryColor: '#634A3A',
    secondaryColor: '#D9D4CA', backgroundColor: '#FAF9F6', textColor: '#352E29',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'lumiere', name: 'Lumière', layout: 'cinematic', primaryColor: '#E2C8A0',
    secondaryColor: '#282522', backgroundColor: '#0C0C0B', textColor: '#FBF8F4',
    headingFont: 'Playfair Display', bodyFont: 'DM Sans',
  },
  {
    id: 'confetti', name: 'Confetti', layout: 'poster', primaryColor: '#842340',
    secondaryColor: '#FFD275', backgroundColor: '#FFFEFB', textColor: '#431A29',
    headingFont: 'Space Grotesk', bodyFont: 'DM Sans',
  },
  {
    id: 'pawprint', name: 'Pawprint', layout: 'playground', primaryColor: '#712140',
    secondaryColor: '#FFF4A1', backgroundColor: '#FFFBF1', textColor: '#421529',
    headingFont: 'DM Sans', bodyFont: 'DM Sans',
  },
  {
    id: 'vista', name: 'Vista', layout: 'optic', primaryColor: '#202226',
    secondaryColor: '#DAE1EA', backgroundColor: '#FCFCFC', textColor: '#131519',
    headingFont: 'Space Grotesk', bodyFont: 'DM Sans',
  },
  {
    id: 'halftone', name: 'Halftone', layout: 'comic', primaryColor: '#BE3220',
    secondaryColor: '#FFD454', backgroundColor: '#FFF7E8', textColor: '#201915',
    headingFont: 'Space Grotesk', bodyFont: 'DM Sans',
  },
];
export const defaultTemplate = templates[0].id;
export const fonts = ['DM Sans', 'Playfair Display', 'Space Grotesk', 'system-ui'];
const sections = ['hero', 'categories', 'featuredProducts', 'newArrivals', 'promotionalBanners', 'about', 'contact'];
const text = max => z.string().trim().max(max).regex(/^[^<>\x00-\x08\x0B\x0C\x0E-\x1F]*$/);
const optionalText = max => text(max).default('');
const group = fields => {
  const schema = z.object(fields).strict();
  return schema.default(() => schema.parse({}));
};
const color = z.string().regex(/^#[a-f\d]{6}$/i).or(z.literal('')).default('');
const font = z.enum(fonts).or(z.literal('')).default('');
const unique = values => new Set(values).size === values.length;
const productId = z.string().regex(/^[\da-f]{24}$/i).toLowerCase();
const category = text(150).min(1).toLowerCase();

function httpsLink(...domains) {
  return text(2048).refine(value => {
    if (!value) return true;
    if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.port && (!domains.length ||
      domains.some(domain => url.hostname === domain || url.hostname === 'www.' + domain));
  }).default('');
}
const image = z.union([httpsLink(), z.string().refine(localImageUrl)]).default(''); // additionally checked against the store's upload records on save
export function linkedCategory(link) {
  if (!/^\/products\?category=[^&#]+$/.test(link)) return null;
  const value = new URLSearchParams(link.slice(link.indexOf('?'))).get('category');
  const parsed = category.safeParse(value);
  return parsed.success ? parsed.data : null;
}
const internalLink = text(2048).refine(value => {
  if (!value || /^\/(about|contact|faq|shipping-policy|return-policy|privacy-policy|terms|cart)?$/.test(value)) return true;
  if (/^\/products(\/[a-f\d]{24})?$/.test(value)) return true;
  return linkedCategory(value) !== null;
}).default('');
const policy = group({ enabled: z.boolean().default(false), heading: optionalText(150), content: optionalText(12000) });
const alt = optionalText(180);
// Storefront copy is plain text. Pricing, payment instructions and order state
// are supplied by checkout, never by a website draft.
const labels = group({
  ...Object.fromEntries([
    'home','products','about','contact','featured','categories','arrivals','contactHeading','viewAll','storyLink',
    'cartLink','menu','browse','spotlight','featureLink','favourites','care','quickView','readMore',
    'catalogTitle','search','allCategories','noResults','details','specifications','addToCart',
    'buyNow','buyWithCart','related','recent','backToShop','fullDetails',
    'storyTitle','missionTitle','contactTitle','mapLink','faqLink','faqTitle','explore',
    'cartTitle','emptyCart','continueShopping','viewCart','checkoutLink','backToCart',
    'checkoutTitle','contactDetails','deliveryDetails','summaryTitle','trackOrder',
  ].map(key => [key, optionalText(50)])),
  footer: optionalText(160),
  catalogIntro: optionalText(320),
  emptyCatalog: optionalText(160),
  productNote: optionalText(320),
  contactIntro: optionalText(320),
  faqIntro: optionalText(320),
  cartNote: optionalText(320),
  checkoutNote: optionalText(320),
  thankYou: optionalText(320),
});
// A closed map supplies missing keys on old documents and permits partial edits.
const accents = group(Object.fromEntries(templates.map(({ id }) => [id, group({
  caption: optionalText(60),
  benefits: z.array(text(100)).max(3).default([]),
})])));
const button = { buttonText: optionalText(60), buttonLink: internalLink };
const enabled = z.boolean().default(true);
const disabled = z.boolean().default(false);

// A single strict schema for both snapshots prevents Mongoose's implicit casts
// from turning malformed input into valid strings or booleans.
export const websiteSchema = z.object({
  labels, accents,
  template: z.enum(templates.map(t => t.id)).default(defaultTemplate),
  // Server-maintained preference while a saved Premium design is unavailable.
  fallbackTemplate: z.enum(templates.map(t => t.id)).optional(),
  branding: group({
    primaryColor: color, secondaryColor: color, backgroundColor: color, textColor: color,
    headingFont: font, bodyFont: font, favicon: image,
  }),
  announcement: group({ enabled: disabled, text: optionalText(200), link: internalLink, backgroundColor: color, textColor: color }),
  hero: group({
    enabled, alt, desktopImage: image, mobileImage: image, heading: optionalText(150),
    subheading: optionalText(500), ...button, textAlignment: z.enum(['left', 'center', 'right']).default('left'),
  }),
  homepage: group({
    autoplay: enabled, slideSeconds: z.number().int().min(4).max(12).default(6),
    customOrder: disabled,
    spotlightId: productId.or(z.literal('')).default(''),
    featuredProductIds: z.array(productId).max(100).refine(unique).default([]),
    featuredCategorySections: z.array(z.object({
      category, alt, displayName: optionalText(100), image,
    }).strict()).max(100).refine(items => unique(items.map(i => i.category))).default([]),
    showNewArrivals: enabled, showFeaturedProducts: enabled, showCategories: enabled,
    showAboutSection: enabled, showContactSection: enabled, showPromotionalBanners: enabled,
    sectionOrder: z.array(z.enum(sections)).length(sections.length).refine(unique).default(sections),
    promotionalBanners: z.array(z.object({
      image, alt, heading: optionalText(150), description: optionalText(500), ...button,
    }).strict()).max(12).default([]),
  }),
  about: group({
    enabled: disabled, heading: optionalText(150), description: optionalText(2000),
    image, alt, mission: optionalText(1000), brandStory: optionalText(6000),
  }),
  contact: group({
    enabled: disabled, email: z.string().trim().max(254).email().or(z.literal('')).default(''),
    phone: z.string().trim().max(32).regex(/^\+?[\d ()-]+$/).refine(v => /^\d{7,15}$/.test(v.replace(/\D/g, '')))
      .or(z.literal('')).default(''),
    address: optionalText(600), workingHours: optionalText(300),
    mapLink: httpsLink('maps.google.com', 'maps.app.goo.gl', 'google.com', 'maps.apple.com', 'openstreetmap.org')
      .refine(link => {
        if (!link) return true;
        const url = URL.parse(link);
        return url && (!/^(www\.)?google\.com$/.test(url.hostname) || /^\/maps(\/|$)/.test(url.pathname));
      }),
  }),
  socialLinks: group({
    instagram: httpsLink('instagram.com'), facebook: httpsLink('facebook.com'),
    youtube: httpsLink('youtube.com', 'youtu.be'), x: httpsLink('x.com', 'twitter.com'),
  }),
  faq: group({
    enabled: disabled,
    items: z.array(z.object({ question: text(250).min(1), answer: text(2000).min(1) }).strict()).max(50).default([]),
  }),
  customShop: group({
    enabled:z.boolean().default(false), title:optionalText(90), instructions:optionalText(500),
    steps:optionalText(600), lead:optionalText(100), image, productIds:z.array(productId).max(24).refine(unique).default([])
  }),
  returns: returnSettings,
  policies: group({ shippingPolicy: policy, returnPolicy: policy, privacyPolicy: policy, termsAndConditions: policy }),
  seo: group({ title: optionalText(100), description: optionalText(320), socialSharingImage: image }),
}).strict();

const snapshot = {
  type: mongoose.Schema.Types.Mixed,
  validate: value => value == null || websiteSchema.safeParse(value).success,
};
const storeId = { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true, immutable: true };
const contentSchema = new mongoose.Schema({
  storeId: { ...storeId, unique: true },
  revision: { type: Number, min: 0, default: 0, required: true },
  draft: { ...snapshot, required: true, default: () => websiteSchema.parse({}) },
  published: { ...snapshot, default: null },
  lastPublishedAt: { type: Date, default: null },
}, { timestamps: true, strict: 'throw', versionKey: false });

const assetSchema = new mongoose.Schema({
  storeId,
  url: { type: String, required: true },
  publicId: { type: String, required: true },
}, { timestamps: true });
assetSchema.index({ storeId: 1, url: 1 }, { unique: true });

export const WebsiteAsset = mongoose.model('WebsiteAsset', assetSchema);
export default mongoose.model('StoreContent', contentSchema);
