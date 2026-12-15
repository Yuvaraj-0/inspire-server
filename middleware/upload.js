import multer from 'multer';

// Store files in memory so we can pipe the buffer straight to Cloudinary
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 20, fields: 64, parts: 84, fieldSize: 256 * 1024 }, // 5 MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(Object.assign(new Error('Only image files are allowed'), { status: 400 }), false);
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
