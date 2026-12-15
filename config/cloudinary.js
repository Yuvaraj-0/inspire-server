import { v2 as cloudinary } from 'cloudinary';
import { fail } from '../middleware/tenant.js';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_SECRET,
});

/**
 * Upload an image buffer to Cloudinary
 * @param {Buffer} buffer - file buffer from multer
 * @returns {Promise<{url: string, publicId: string}>}
 */
export function uploadImage(buffer, storeId) {
  return uploadToFolder(buffer, `nextlevell-products/${storeId}`);
}

export function uploadWebsiteImage(buffer, storeId, folder) {
  return uploadToFolder(buffer, `stores/${storeId}/${folder}`);
}

function uploadToFolder(buffer, folder) {
  const { cloud_name, api_key, api_secret } = cloudinary.config();
  if (![cloud_name, api_key, api_secret].every(value => typeof value === 'string' && value.trim())) {
    throw fail(503, 'Photo uploads are unavailable. Remove the newly selected photos to save, or try again later.');
  }
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: 'image' },
      (error, result) => {
        if (error) return reject(error);
        resolve({ url: result.secure_url, publicId: result.public_id });
      }
    );
    stream.end(buffer);
  });
}

/**
 * Delete an image from Cloudinary by its public_id
 * @param {string} publicId
 */
export async function deleteImage(publicId) {
  if (!publicId) return;
  await cloudinary.uploader.destroy(publicId);
}

export default cloudinary;
