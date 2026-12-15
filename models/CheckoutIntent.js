import mongoose from 'mongoose';
import Order from './Order.js';

// Keep the server-priced purchase separate from paid orders until signature verification.
const schema = Order.schema.clone();
schema.index({ razorpayOrderId: 1 }, { unique: true });
export default mongoose.model('CheckoutIntent', schema);
