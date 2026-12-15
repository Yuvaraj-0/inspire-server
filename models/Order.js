import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema(
  {
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', index: true, required: true, immutable: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    checkoutType: { type: String, enum: ['guest', 'authenticated'] },
    customer: {
      name: String,
      email: String,
      normalizedEmail: String,
      phone: String,
    },
    items: [
      {
        productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        name: String,
        price: Number,
        lineAmount: Number,
        quantity: Number,
        image: String,
        size: String,
        color: String,
      },
    ],
    totalAmount: { type: Number, required: true },
    discount:{type:new mongoose.Schema({code:String,amount:Number,subtotal:Number},{_id:false}),immutable:true},
    firstDiscount:{type:Boolean,immutable:true},
    stockApplied:{type:Boolean,select:false},couponId:{type:mongoose.Schema.Types.ObjectId,select:false},couponClaim:{type:String,select:false},
    testPayment: {type:Boolean,select:false},
    paymentStatus: { type: String, enum: ['paid'] },
    paymentMethod: { type: String, enum: ['cod', 'razorpay','simulation','razorpay_test'] },
    checkoutRequestId: { type: String, select: false },
    requestHash: { type: String, select: false },
    paymentId: { type: String },
    razorpayOrderId: { type: String },
    status: {
      type: String,
      enum: ['pending', 'paid', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'],
      default: 'pending',
    },
    statusHistory: [{
      _id: false, status: String, changedAt: { type: Date, default: Date.now },
      changedBy: { type: mongoose.Schema.Types.ObjectId, select: false },
    }],
    shipping: {
      courierName: String, trackingNumber: String, trackingUrl: String,
      estimatedDeliveryDate: String, customerNote: String, shippedAt: Date, deliveredAt: Date,
    },
    address: {
      name: String,
      address: String,
      city: String,
      state: String,
      pincode: String,
      landmark: String,
      phone1: String,
      phone2: String,
      deliveryInstructions: String,
    },
  },
  { timestamps: true }
);

orderSchema.index({storeId:1,userId:1,firstDiscount:1},{unique:true,partialFilterExpression:{firstDiscount:true}});
orderSchema.index({ storeId: 1, userId: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1, _id: -1 });
orderSchema.index({ status: 1, updatedAt: 1 });
orderSchema.index({ storeId: 1, createdAt: -1 });
orderSchema.index({ storeId: 1, checkoutRequestId: 1 }, {
  unique: true, partialFilterExpression: { checkoutRequestId: { $type: 'string' } },
});

orderSchema.set('toJSON', {
  virtuals: true,
  transform: (doc, ret) => {
    // The delivery contact can differ from the customer's private login email.
    if (ret.checkoutType === 'authenticated') {
      ret.userId = doc.userId?._id?.toString() ?? null;
    }
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    for (const event of ret.statusHistory || []) delete event.changedBy;
    for(const k of ['stockApplied','couponId','couponClaim','testPayment'])delete ret[k];
    delete ret.requestHash;
    delete ret.checkoutRequestId;
  },
});

export default mongoose.model('Order', orderSchema);
