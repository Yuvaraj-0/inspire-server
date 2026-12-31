import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  storeId: { type: mongoose.Schema.Types.ObjectId, required: true },
  device: { type: String, required: true, unique: true },
  endpoint: { type: String, required: true, unique: true },
  keys: { auth: { type: String, required: true }, p256dh: { type: String, required: true } },
  version: { type: Number, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { timestamps: true });
schema.index({ storeId: 1, ownerId: 1, expiresAt: 1 });

export default mongoose.model('SellerPush', schema);
