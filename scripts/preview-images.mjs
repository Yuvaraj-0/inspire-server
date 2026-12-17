// Preload for isolated dev servers which deliberately skip dotenv/config.
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';

const source = new URL('../.env', import.meta.url);
if (process.env.NODE_ENV === 'development' && process.env.IMAGE_STORAGE !== 'local' && existsSync(source)) {
  const settings = parse(readFileSync(source));
  const names = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_SECRET'];
  // Never mix credentials from different accounts or override an explicit configuration.
  if (!names.some(key => process.env[key]) && names.every(key => settings[key]?.trim())) {
    for (const name of names) process.env[name] = settings[name];
  }
}
