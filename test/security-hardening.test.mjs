import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { safePublicError } from '../api/_public-errors.js';
import { publicSeedStatus } from '../api/_seed-status.js';

const api = fileURLToPath(new URL('../api/', import.meta.url));
const readApi = path => readFile(`${api}/${path}`, 'utf8');

test('public provider errors use fixed safe messages and stable codes', () => {
  const response = safePublicError(502, 'Google venue details could not be loaded right now.');
  assert.deepEqual(response, {
    status: 502,
    body: {
      error: 'Google venue details could not be loaded right now.',
      code: 'upstream_unavailable',
    },
  });
  const sanitized = safePublicError(502, 'private project or key detail');
  assert.equal(sanitized.body.error, 'Upstream service unavailable.');
  assert.equal(JSON.stringify(sanitized).includes('private project or key detail'), false);
  assert.equal(safePublicError(429, 'Try again later.').body.code, 'rate_limited');
  assert.equal(safePublicError(504, 'Try again later.').body.code, 'upstream_timeout');
});

test('public seed status omits operational schedule, limits, and cluster names', () => {
  assert.deepEqual(publicSeedStatus(), {
    service: 'panda-london-index',
    status: 'available',
  });
});

test('public photo and venue handlers enable the shared rate limiter', async () => {
  const [venueLive, venuePhotos, placePhoto, photoHandler, pandaAi] = await Promise.all([
    readApi('_venue-live.js'),
    readApi('_venue-photos.js'),
    readApi('place-photo.js'),
    readApi('_place-photo-handler.js'),
    readApi('panda-ai.js'),
  ]);
  assert.match(venueLive, /maxPerWindow\s*=\s*INTERACTIVE_MAX_PER_MINUTE/);
  assert.match(venuePhotos, /methods:\s*\['GET',\s*'OPTIONS'\],\s*limit:\s*true/);
  assert.match(venuePhotos, /maxPerWindow:\s*PHOTO_MAX_PER_MINUTE/);
  assert.match(placePhoto, /createPlacePhotoHandler/);
  assert.match(photoHandler, /methods:\s*\['GET',\s*'OPTIONS'\],\s*limit:\s*true/);
  assert.match(pandaAi, /maxPerWindow:INTERACTIVE_MAX_PER_MINUTE/);
  assert.match(pandaAi, /rateLimitBucket:'panda-ai'/);
});

test('interactive Places calls rely on Google quotas; Routes retain their shared budget', async () => {
  const [venueLive, pandaAi] = await Promise.all([
    readApi('_venue-live.js'),
    readApi('panda-ai.js'),
  ]);
  assert.equal((venueLive.match(/^\s*'places',\s*$/gm) || []).length, 4);
  assert.equal((venueLive.match(/^\s*'routes',\s*$/gm) || []).length, 3);
  assert.match(venueLive, /if \(budgetKind === 'routes'\)/);
  assert.doesNotMatch(venueLive, /PANDA_DAILY_PLACES_LIMIT/);
  assert.doesNotMatch(pandaAi, /consumeDailyBudget\(db\(\),\s*['"]places['"]/);
  assert.doesNotMatch(pandaAi, /PANDA_DAILY_PLACES_LIMIT/);
  assert.match(venueLive, /process\.env\.PANDA_DAILY_ROUTES_LIMIT/);
});

test('photo metadata is fetched on demand and photo media is never cached', async () => {
  const [venuePhotos, placePhoto] = await Promise.all([
    readApi('_venue-photos.js'),
    readApi('place-photo.js'),
  ]);
  assert.doesNotMatch(venuePhotos, /venue_photo_cache_v1|photoCache|inFlightPhotos/);
  assert.doesNotMatch(venuePhotos, /consumeDailyBudget|PANDA_DAILY_PLACES_LIMIT|FIREBASE_SERVICE_ACCOUNT/);
  assert.match(venuePhotos, /let photos = await getVenuePhotos\(placeId\)/);
  assert.doesNotMatch(venuePhotos, /PANDA_DAILY_PHOTO_LIMIT|fetchBudgetedPhoto/);
  assert.match(venuePhotos, /async function fetchPhotoMedia\(url\)/);
  assert.match(venuePhotos, /retries:\s*0/);
  assert.match(venuePhotos, /maxPerWindow:\s*PHOTO_MAX_PER_MINUTE/);
  assert.doesNotMatch(venuePhotos.slice(venuePhotos.indexOf('async function fetchPhotoMedia'), venuePhotos.indexOf('async function getVenuePhotoImage')), /consumeBudget/);
  const placePhotoHandler = await readApi('_place-photo-handler.js');
  assert.match(placePhotoHandler, /maxPerWindow:\s*PHOTO_MAX_PER_MINUTE/);
  assert.match(placePhotoHandler, /Cache-Control', 'private, no-store'/);
  assert.doesNotMatch(placePhotoHandler, /consumeBudget|getStore|PANDA_DAILY_PHOTO_LIMIT/);
});

test('Banging paid Places and route calls require configured shared budgets', async () => {
  const banging = await readApi('_banging-directory.js');
  assert.match(banging, /export async function withBangingRouteElementBudget/);
  assert.match(banging, /configuredDailyLimit\(process\.env\.PANDA_BANGING_DAILY_ROUTE_ELEMENTS\)/);
  assert.match(banging, /await withBangingRouteElementBudget\(chunk\.length\)/);
  assert.doesNotMatch(banging, /withBudget\('places'\)/);
  assert.match(banging, /bypassCache:\s*true/);
});

test('venue routes do not pass raw transit/provider error messages to clients', async () => {
  const [venueLive, transit, venuePhotos] = await Promise.all([
    readApi('_venue-live.js'),
    readApi('partner/venues/[placeId]/transit.js'),
    readApi('_venue-photos.js'),
  ]);
  assert.match(venueLive, /safePublicError\(error\?\.status,\s*fallbackMessage\)/);
  assert.doesNotMatch(transit, /json\(\{\s*error:\s*error\.message\s*\}\)/);
  assert.match(venuePhotos, /safePublicError\(error\?\.status,\s*'Google venue photos are unavailable right now\.'\)/);
});
