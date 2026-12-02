// Place photo proxy — Vercel serverless function.
// Streams a real Google Places (New) photo without exposing the API key.
// Public photo proxy: origin allow-list and per-user/IP rate limit.
import { applyGuard } from './_guard.js';
import { fetchPhoto } from './_photo-fetch.js';
import { createPlacePhotoHandler } from './_place-photo-handler.js';

export default createPlacePhotoHandler({
  guard: applyGuard,
  fetchImage: fetchPhoto,
  getApiKey: () => process.env.GOOGLE_MAPS_API_KEY,
});
