import {quoteDesigns} from './designs.js';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import { fail } from '../middleware/tenant.js';

export async function priceItems(input, storeId, { checkStock = false, terms, req } = {}) {
  if (!Array.isArray(input) || !input.length) throw fail(400, 'Cart is empty');
  if (input.some(i => !mongoose.isObjectIdOrHexString(i?.productId) || !Number.isSafeInteger(i.quantity) || i.quantity < 1)) {
    throw fail(400, 'Invalid product or quantity');
  }
  const products = await Product.find({ hidden:{$ne:true}, storeId, _id: { $in: input.map(i => i.productId) } });
  const byId = new Map(products.map(p => [p.id, p]));
  const demand=new Map();
  const items=input.map(item => {
    const product = byId.get(item.productId.toLowerCase());
    if (!product) throw fail(404, 'Product not found');
    if(product.personalization?.mode==='required'&&!item.designId)throw fail(409,'Personalize '+product.name+' before checkout.');
    if(item.designId&&(!product.personalization||product.personalization.mode==='off'))throw fail(409,'Personalization is unavailable. Review your basket.');
    let price = product.basePrice;
    let image = product.images[0];
    let color = '', sizeId;
    if (checkStock && !product.variants.length && (item.color || item.size)) throw fail(400, 'Invalid product options');
    if (checkStock && product.variants.length && (!item.color || !item.size)) throw fail(400, 'Select a color and size');
    if (product.variants.length) {
      const matches = product.variants.filter(v => (!item.color || v.color === item.color)
        && v.sizes.some(s => s.size === item.size));
      if (matches.length !== 1) throw fail(400, 'Select a valid color and size for ' + product.name);
      color = matches[0].color;
      const size = matches[0].sizes.find(s => s.size === item.size);
      const key=JSON.stringify([product.id,color,item.size]);
      const total=(demand.get(key)||0)+item.quantity;
      demand.set(key,total);
      if (checkStock && total > size.stock) throw fail(409, 'Insufficient stock for ' + product.name);
      price = size.price;
      sizeId = size.id;
      image = matches[0].images[0] || image;
    }
    terms?.push({rule:product.returnRule, sizeId, productId:product.id, color, size:item.size});
    return { productId: product._id, name: product.name, price, quantity: item.quantity, image, color, size: item.size };
  });
  if(input.some(l=>l.designId))await quoteDesigns(req,byId,input,items);
  return items;
}
