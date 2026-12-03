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
  assert.match(venueLive, /applyVenueGuard\(req,\s*res,\s*\{\s*limit\s*=\s*true\s*\}/);
  assert.match(venueLive, /rateLimitBucket:\s*'partner-venue-live',\s*maxPerWindow:\s*150/);
  assert.match(venuePhotos, /methods:\s*\['GET',\s*'OPTIONS'\],\s*limit:\s*true/);
  assert.match(placePhoto, /createPlacePhotoHandler/);
  assert.match(photoHandler, /methods:\s*\['GET',\s*'OPTIONS'\],\s*limit:\s*true/);
  assert.match(pandaAi, /rateLimitBucket:\s*'panda-ai',\s*maxPerWindow:\s*150/);
});

test('interactive Places calls bypass Firestore daily budgets while Routes keeps its own ceiling', async () => {
  const [venueLive, pandaAi, discovery] = await Promise.all([
    readApi('_venue-live.js'),
    readApi('panda-ai.js'),
    readApi('_discovery-lite.js'),
  ]);
  assert.doesNotMatch(venueLive, /PANDA_DAILY_PLACES_LIMIT/);
  assert.match(venueLive, /if \(budgetKind === 'routes'\)/);
  assert.match(venueLive, /consumeDailyBudget\(budgetStore \|\| db\(\), budgetKind, limit\)/);
  assert.match(venueLive, /process\.env\.PANDA_DAILY_ROUTES_LIMIT/);
  assert.doesNotMatch(pandaAi, /PANDA_DAILY_PLACES_LIMIT/);
  assert.doesNotMatch(discovery, /discoveryDailyLimit|consumeBudget\(store,\s*'places'/);
});

test('live Google-backed responses are private and never browser or CDN cached', async () => {
  const [pandaAi, nearestTransit, weather, walking, transit, profile] = await Promise.all([
    readApi('panda-ai.js'),
    readApi('partner/transit/nearest.js'),
    readApi('partner/venues/[placeId]/weather.js'),
    readApi('partner/venues/[placeId]/walking.js'),
    readApi('partner/venues/[placeId]/transit.js'),
    readApi('partner/venues/[placeId]/profile.js'),
  ]);
  for (const source of [pandaAi, nearestTransit, weather, walking, transit, profile]) {
    assert.match(source, /Cache-Control.{0,32}private, no-store/);
  }
  for (const source of [nearestTransit, weather, walking, transit]) {
    assert.doesNotMatch(source, /Cache-Control.{0,80}(?:max-age|s-maxage)/);
  }
});

test('photo metadata is fetched on demand and photo media is never cached', async () => {
  const [venuePhotos, placePhoto, placePhotoHandler, venuePhotoList] = await Promise.all([
    readApi('_venue-photos.js'),
    readApi('place-photo.js'),
    readApi('_place-photo-handler.js'),
    readApi('partner/venues/[placeId]/photos.js'),
  ]);
  assert.doesNotMatch(venuePhotos, /venue_photo_cache_v1|photoCache|inFlightPhotos/);
  assert.match(venuePhotos, /let photos = await getVenuePhotos\(placeId\)/);
  assert.doesNotMatch(venuePhotos, /PANDA_DAILY_(?:PLACES|PHOTO)_LIMIT|consumeDailyBudget/);
  assert.match(venuePhotos, /retries:\s*0/);
  assert.match(venuePhotos, /maxPerWindow:\s*150/);
  assert.match(placePhoto, /createPlacePhotoHandler/);
  assert.match(placePhotoHandler, /maxPerWindow:\s*150/);
  assert.match(placePhotoHandler, /Cache-Control', 'private, no-store'/);
  assert.match(placePhotoHandler, /retries:\s*0/);
  assert.doesNotMatch(placePhotoHandler, /consumeBudget|daily_budget|PANDA_DAILY_PHOTO_LIMIT/);
  assert.match(venuePhotoList, /allPhotos\.slice\(0, limit\)/);
  assert.match(venuePhotoList, /Cache-Control', 'private, no-store'/);
});

test('partner venue imports cannot break the whole function on an absent budget export', async () => {
  const [venuesRoute, venueHandler, planner, banging] = await Promise.all([
    readApi('partner/venues.js'),
    readApi('_partner-venues-handler.js'),
    readApi('_planner-directory.js'),
    readApi('_banging-directory.js'),
  ]);
  assert.match(venuesRoute, /import \{ getPlannerPool \} from '\.\.\/_planner-directory\.js'/);
  assert.match(venuesRoute, /createPartnerVenuesHandler/);
  assert.match(venueHandler, /applyVenueGuard\(req,\s*res,\s*\{\s*limit:\s*true\s*\}\)/);
  assert.match(planner, /await import\('\.\/_banging-directory\.js'\)/);
  assert.match(planner, /await import\('\.\/_venue-live\.js'\)/);
  assert.match(banging, /failures\.set\(key,\s*\{\s*until:\s*Date\.now\(\)\s*\+\s*3_000/);
  assert.doesNotMatch(planner, /\bwithBudget\b/);
  assert.match(banging, /export async function refresh\b/);
  assert.match(planner, /venueWithoutPhotoReferences/);
  assert.doesNotMatch(planner, /venue\.photoNames\?\.length/);
});

test('Banging photo-bearing responses are not cached and failures retry quickly', async () => {
  const venueHandler = await readApi('_partner-venues-handler.js');
  assert.match(venueHandler, /Cache-Control', 'private, no-store'/);
  assert.match(venueHandler, /Retry-After', '3'/);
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
