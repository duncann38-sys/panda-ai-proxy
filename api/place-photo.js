// Place photo proxy — Vercel serverless function.
// Streams a real Google Places (New) photo without exposing the API key.
// Public photo proxy: origin allow-list, per-instance rate limit, and shared daily budget.
import { applyGuard } from './_guard.js';
import { fetchPhoto } from './_photo-fetch.js';
import { db } from './_venue-live.js';
import { consumeDailyBudget } from './_cost-controls.js';
import { createPlacePhotoHandler } from './_place-photo-handler.js';

export default createPlacePhotoHandler({
  guard: applyGuard,
  fetchImage: fetchPhoto,
  getStore: db,
  consumeBudget: consumeDailyBudget,
  getApiKey: () => process.env.GOOGLE_MAPS_API_KEY,
  getDailyLimit: () => process.env.PANDA_DAILY_PHOTO_LIMIT,
});
