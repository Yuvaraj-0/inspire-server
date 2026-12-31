import mongoose from 'mongoose';
import { z } from 'zod';
import { titles } from '../services/sellerGuide.js';
import { fail } from '../middleware/tenant.js';
import { audit } from './access.js';

const Video = mongoose.model('GuideVideo', new mongoose.Schema({
  _id: String, video: { type: String, required: true },
}, { timestamps: true }));

// Persist only a video ID. Never embed, redirect to or fetch user-supplied URLs.
export function videoId(input) {
  let url;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const { hostname, pathname, searchParams } = url;
  const youtube = ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(hostname);
  const id = hostname === 'youtu.be' ? pathname.slice(1) : !youtube ? null :
    pathname === '/watch' ? searchParams.get('v') : pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)$/)?.[1];
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}
export async function guideVideos() {
  return Object.fromEntries((await Video.find().select('video').lean()).map(row => [row._id, row.video]));
}
export async function getVideos(req, res) {
  const videos = await guideVideos();
  res.json(Object.entries(titles).map(([id, title]) => ({ id, title, video: videos[id] || '' })));
}
export async function saveVideo(req, res) {
  const parsed = z.object({ id: z.enum(Object.keys(titles)), url: z.string().trim().max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) throw fail(400, 'Choose a guide and enter a YouTube link.');
  const { id, url } = parsed.data;
  const video = videoId(url);
  if (url && !video) throw fail(400, 'Paste an HTTPS YouTube video or Shorts link.');
  if (video) await Video.updateOne({ _id: id }, { $set: { video } }, { upsert: true });
  else await Video.deleteOne({ _id: id });
  await audit(req, 'guide.video', 'success', { target: id, change: video || 'removed' });
  res.json({ video: video || '' });
}
