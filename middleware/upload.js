import multer from 'multer';

import { fail } from './tenant.js';

// Validate and normalize in memory before writing to the selected storage provider.
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 20, fields: 64, parts: 84, fieldSize: 256 * 1024 }, // 5 MB max
  fileFilter: (req, file, cb) => {
    if (['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(fail(400, 'Choose a JPEG, PNG or WebP photo.'), false);
    }
  },
});

export default upload;

export function supportedImage(file) {
  if (!file) return false;
  const { buffer, mimetype } = file;
  if (mimetype === 'image/png') return buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (mimetype === 'image/jpeg') return buffer.subarray(0, 3).toString('hex') === 'ffd8ff';
  return mimetype === 'image/webp' && buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP';
}
