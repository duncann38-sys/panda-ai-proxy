import { applyGuard } from './_guard.js';
import admin from 'firebase-admin';
import { consumeDailyBudget, recordCostEvent } from './_cost-controls.js';
import { fetchPhoto } from './_photo-fetch.js';
import { safePublicError } from './_public-errors.js';

const GOOGLE_DETAILS_URL = 'https://places.googleapis.com/v1/places';
const GOOGLE_PHOTO_FIELD_MASK = 'photos.name,photos.authorAttributions';
const MAX_VENUE_PHOTOS = 10;
const DEFAULT_PHOTO_DIMENSION = 900;
const MAX_PHOTO_DIMENSION = 1600;
const VALID_PLACE_ID = /^[A-Za-z0-9_-]{8,256}$/;
let _db = null;
let _dbTried = false;

function db() {
  if (_dbTried) return _db;
  _dbTried = true;
  try {
    if (!process.env.FIREBASE_SERVICE_ACCOUNT) return (_db = null);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
      });
    }
    _db = admin.firestore();
  } catch {
    _db = null;
  }
  return _db;
}

function requestError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function apiKey() {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) throw requestError('Google venue photos are not configured.', 503);
  return key;
}

export function applyVenuePhotoGuard(req, res) {
  return applyGuard(req, res, { methods: ['GET', 'OPTIONS'], limit: true, rateLimitBucket: 'google-place-photos', maxPerWindow: 150 });
}

export function isValidPlaceId(value) {
  return typeof value === 'string' && VALID_PLACE_ID.test(value);
}

export function sendVenuePhotoError(res, error) {
  const result = safePublicError(error?.status, 'Google venue photos are unavailable right now.');
  res.status(result.status).json(result.body);
}

export function createVenuePhotoService({
  getStore,
  consumeBudget,
  recordCost,
  fetch,
  getApiKey,
}) {
  async function getVenuePhotos(placeId) {
    const budget = await consumeBudget(
      getStore(),
      'places',
      process.env.PANDA_DAILY_PLACES_LIMIT,
    );
    if (!budget.allowed) {
      throw requestError(
        'Google venue photos are unavailable right now.',
        budget.reason === 'limit' ? 429 : 503,
      );
    }
    recordCost('photo_metadata_provider_call');
    const response = await fetch(
      GOOGLE_DETAILS_URL + '/' + encodeURIComponent(placeId),
      {
        headers: {
          'X-Goog-Api-Key': getApiKey(),
          'X-Goog-FieldMask': GOOGLE_PHOTO_FIELD_MASK,
        },
      },
      { retries: 0 },
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw requestError(
        'Google venue photos are unavailable right now.',
        response.status === 429 ? 429 : 502,
      );
    }

    return (payload.photos || [])
      .flatMap((photo) => photo?.name ? [{
        name: photo.name,
        attribution: (photo.authorAttributions || [])
          .filter((item) => Boolean(item?.displayName))
          .map((item) => ({ displayName: item.displayName, uri: item.uri })),
      }] : [])
      .slice(0, MAX_VENUE_PHOTOS);
  }

  async function fetchBudgetedPhoto(url) {
    const budget = await consumeBudget(
      getStore(),
      'photos',
      process.env.PANDA_DAILY_PHOTO_LIMIT,
    );
    if (!budget.allowed) {
      throw requestError(
        'Google venue photos are unavailable right now.',
        budget.reason === 'limit' ? 429 : 503,
      );
    }
    return fetch(url, { headers: { 'X-Goog-Api-Key': getApiKey() } }, { retries: 0 });
  }

  async function getVenuePhotoImage(placeId, photoIndex, requestedDimension = DEFAULT_PHOTO_DIMENSION) {
    const dimension = Number(requestedDimension);
    if (!Number.isInteger(dimension) || dimension < 1 || dimension > MAX_PHOTO_DIMENSION) {
      throw requestError('Choose a valid Google venue photo size.', 400);
    }
    let photos = await getVenuePhotos(placeId);
    let photo = photos[photoIndex];
    if (!photo) throw requestError('This venue does not have that Google photo.', 404);

    let response = await fetchBudgetedPhoto(
      'https://places.googleapis.com/v1/' + encodeURI(photo.name)
        + '/media?maxHeightPx=' + dimension + '&maxWidthPx=' + dimension,
    );
    if ([400, 404, 410].includes(response.status)) {
      // A photo name may expire. Fetch current metadata once, then retry only once.
      photos = await getVenuePhotos(placeId);
      photo = photos[photoIndex];
      if (!photo) throw requestError('This venue does not have that Google photo.', 404);
      response = await fetchBudgetedPhoto(
        'https://places.googleapis.com/v1/' + encodeURI(photo.name)
        + '/media?maxHeightPx=' + dimension + '&maxWidthPx=' + dimension,
      );
    }
    if (!response.ok) {
      throw requestError(
        'This Google venue photo is unavailable right now.',
        response.status === 429 ? 429 : 502,
      );
    }

    return {
      body: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') || 'image/jpeg',
    };
  }

  return { getVenuePhotos, getVenuePhotoImage };
}

const photoService = createVenuePhotoService({
  getStore: db,
  consumeBudget: consumeDailyBudget,
  recordCost: recordCostEvent,
  fetch: fetchPhoto,
  getApiKey: apiKey,
});

export const getVenuePhotos = photoService.getVenuePhotos;
export const getVenuePhotoImage = photoService.getVenuePhotoImage;
