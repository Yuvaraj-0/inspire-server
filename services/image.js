import sharp from 'sharp';
import { fail } from '../middleware/tenant.js';

const formats = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };
const invalid = () => fail(400, 'Choose a valid JPEG, PNG or WebP photo up to 5 MB.');

// Decode the full image before persisting any bytes. A correct header alone is insufficient.
export async function preparePhoto(file,{master=false}={}) {
  if (!file?.buffer || !formats[file.mimetype]) throw invalid();
  try {
    const image = sharp(file.buffer, { limitInputPixels: 50_000_000, failOn: 'warning' });
    const { format, pages } = await image.metadata();
    if (format !== formats[file.mimetype] || pages > 1) throw invalid();
    const oriented=image.rotate();
    const bytes = master ? await oriented.toFormat(format,format==='png'?{compressionLevel:8}:{quality:96}).toBuffer() : await oriented.resize(3200, 3200, {
      fit: 'inside', withoutEnlargement: true,
    }).toFormat(format, format === 'png' ? {compressionLevel: 8} : {quality: 90}).toBuffer();
    return { bytes, format };
  } catch { throw invalid(); }
}

export async function verifyInlinePhoto(data) {
  const buffer = Buffer.from(data.slice('data:image/jpeg;base64,'.length), 'base64');
  await preparePhoto({buffer, mimetype: 'image/jpeg'});
}
