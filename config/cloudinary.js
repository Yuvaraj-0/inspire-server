import { v2 as cloudinary } from 'cloudinary';
import { fail } from '../middleware/tenant.js';
import { preparePhoto } from '../services/image.js';
import { localImagesEnabled, saveLocalImage, localAsset, removeLocalImage } from './localImages.js';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_SECRET,
});

export function uploadImage(file, storeId) {
  return uploadToFolder(file, `nextlevell-products/${storeId}`);
}

export function uploadWebsiteImage(file, storeId, folder) {
  return uploadToFolder(file, `stores/${storeId}/${folder}`);
}

async function uploadToFolder(file, folder) {
  const {bytes, format} = await preparePhoto(file);
  if (localImagesEnabled()) {
    try {
      return await saveLocalImage(bytes, folder, format);
    } catch {
      throw fail(503, 'Local photo storage is unavailable. Check the upload directory and retry.');
    }
  }
  const { cloud_name, api_key, api_secret } = cloudinary.config();
  if (![cloud_name, api_key, api_secret].every(value => typeof value === 'string' && value.trim())) {
    throw fail(503, 'Photo uploads are unavailable. Remove the newly selected photos to save, or try again later.');
  }
  try {
    return await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder, resource_type: 'image', timeout: 60000 },
        (error, result) => {
          if (error || !result?.secure_url?.startsWith('https://') || !result.public_id?.startsWith(folder + '/')) {
            return reject(new Error('Upload did not complete'));
          }
          resolve({ url: result.secure_url, publicId: result.public_id });
        }
      );
      stream.once?.('error', reject);
      stream.end(bytes);
    });
  } catch {
    throw fail(502, 'Image upload failed. Your changes were not saved. Please retry.');
  }
}

export async function deleteImage(publicId) {
  if (!publicId) return;
  if (localAsset(publicId)) return removeLocalImage(publicId);
  if (localImagesEnabled()) throw new Error('Cloud images cannot be deleted in local mode');
  await cloudinary.uploader.destroy(publicId);
}

export default cloudinary;
