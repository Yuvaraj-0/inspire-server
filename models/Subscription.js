import mongoose from 'mongoose';

const subscriptionSchema = new mongoose.Schema({
  paymentRevision: { type: Number, select: false },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  requestedTier: { type: String, match: /^[a-z][a-z0-9-]{1,39}$/ },
  providerPlanId: String,
  monthlyPrice: Number,
  verifiedPlan: Boolean,
  verifiedPremium: Boolean,
  plan: { type: String, match: /^[a-z][a-z0-9-]{1,39}$/, default: 'free', required: true },
  razorpaySubId: { type: String, default: null },
  attemptId: String,
  attemptStartedAt: Date,
  lastEventAt: { type: Number, default: 0 },
  eventRank: { type: Number, default: 0 },
  status: { type: String, default: 'inactive' },
  currentPeriodEnd: { type: Date, default: null },
}, { timestamps: true });

subscriptionSchema.index({ razorpaySubId: 1 }, { unique: true, partialFilterExpression: { razorpaySubId: { $type: 'string' } } });
subscriptionSchema.index({ attemptId: 1 }, { unique: true, sparse: true });

export default mongoose.model('Subscription', subscriptionSchema);
