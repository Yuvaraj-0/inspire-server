import { pushNewOrder } from './sellerPush.js';
import { EventEmitter } from 'node:events';

// Notify open seller screens only after commit. The database backs the inbox
// across disconnects, restarts and requests served by another instance.
export const alerts = new EventEmitter();
alerts.setMaxListeners(20);
export function orderCommitted(order) {
  alerts.emit(String(order.storeId));
  void pushNewOrder(order).catch(() => console.warn('Seller push dispatch unavailable'));
}
