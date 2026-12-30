import mongoose from 'mongoose';

export const RESERVED_STORE_SLUGS = new Set([
  'admin', 'api', 'www', 'app', 'login', 'signup', 'dashboard', 's',
  'explore', 'billing', 'auth',
]);

export const STORE_SLUG_PATTERN = /^[a-z0-9-]{3,30}$/;

const storeSchema = new mongoose.Schema({
  paymentRevision: { type: Number, select: false },
  guideCheckoutTier: { type: String, enum: ['free', 'basic', 'premium'], select: false },
  guideSharedSlug: { type: String, select: false },
  manualPlan: { type: String, match: /^[a-z][a-z0-9-]{1,39}$/, select: false },
  grantPlan: {type:String,enum:['basic','premium'],select:false},
  grantUntil: {type:Date,select:false},
  legacy: { type: Boolean },
  sellerCategories: { type: [String], select: false, default: undefined },
  developmentPlan: { type: String, match: /^[a-z][a-z0-9-]{1,39}$/, select: false },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  slug: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    match: STORE_SLUG_PATTERN,
    validate: {
      validator: (slug) => !RESERVED_STORE_SLUGS.has(slug),
      message: 'This store URL is reserved',
    },
  },
  whatsapp: { type: String, trim: true, default: '' },
  logo: { type: String, trim: true, default: '' },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

storeSchema.index({ legacy: 1 }, { unique: true, partialFilterExpression: { legacy: true } });

// An entitlement or ownership change retires any earlier checkout consent.
const accessFields = ['manualPlan', 'developmentPlan', 'grantPlan', 'grantUntil', 'ownerId', 'isActive'];
storeSchema.pre(['updateOne', 'findOneAndUpdate', 'updateMany'], function () {
  const update = this.getUpdate();
  if (accessFields.some(k => Object.hasOwn(update, k) || k in (update.$set || {}) || k in (update.$unset || {})))
    (update.$inc ??= {}).paymentRevision = 1;
});
storeSchema.pre('save', function () {
  if (!this.isNew && accessFields.some(k => this.isModified(k))) this.$inc('paymentRevision', 1);
});

export default mongoose.model('Store', storeSchema);
