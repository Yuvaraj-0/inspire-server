import mongoose from 'mongoose';

// The login is shared. Profile data and address books belong to one storefront.
const address = new mongoose.Schema(
  {
    label: String,
    name: String,
    phone: String,
    phone2: String,
    address: String,
    city: String,
    state: String,
    pincode: String,
    landmark: String,
    deliveryInstructions: String,
    isDefault: Boolean,
  },
  { strict: 'throw' },
);
const customer = new mongoose.Schema(
  {
    storeId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
    name: String,
    phone: String,
    avatar: String,
    avatarKey: String,
    addresses: [address],
    // A saved guest shipment grants the same limited view as its private tracking link.
    savedShipments: { type: [mongoose.Schema.Types.ObjectId], select: false, default: undefined },
  },
  { optimisticConcurrency: true, strict: 'throw', timestamps: true },
);
customer.index({ storeId: 1, userId: 1 }, { unique: true });
export default mongoose.model('Customer', customer);
