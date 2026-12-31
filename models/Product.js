import mongoose from 'mongoose';

const money = { type: Number, required: true, min: 0, validate: value => Number.isSafeInteger(Math.round(value * 100)) };

const SizeVariantSchema = new mongoose.Schema({
  size: { type: String, required: true },
  stock: { type: Number, required: true, min: 0, default: 0, validate: Number.isSafeInteger },
  price: money
});

const ColorVariantSchema = new mongoose.Schema({
  color: { type: String, required: true },
  colorHex: { type: String, required: true },
  images: [String],
  sizes: [SizeVariantSchema]
});

const productSchema = new mongoose.Schema({
  hidden: {type:Boolean,select:false},
  managedImages: { type: [{ _id: false, url: String, publicId: String }], select: false },
  slot: { type: Number, select: false },
  storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', index: true, required: true, immutable: true },
  name: { type: String, required: true, trim: true },
  category: { type: String, required: true, lowercase: true, trim: true },
  description: { type: String, default: '' },
  basePrice: money,
  personalization: mongoose.Schema.Types.Mixed,
  returnRule: mongoose.Schema.Types.Mixed,

  images: [String],
  variants: [ColorVariantSchema]
}, { 
  timestamps: true,
  toJSON: {
    virtuals: true,
    transform: function(doc, ret) {
      ret.id = ret._id.toString();
      delete ret._id;
      delete ret.__v;
      delete ret.managedImages;
      delete ret.slot;
    }
  }
});

productSchema.index({ storeId: 1, slot: 1 }, { unique: true, partialFilterExpression: { slot: { $type: 'number' } } });

const Product = mongoose.model('Product', productSchema);
export default Product;
