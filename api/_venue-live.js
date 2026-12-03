import { applyGuard, PARTNER_MAX_PER_MINUTE } from './_guard.js';
import { plannerRouteMatrixDurations, PLANNER_ROUTE_DESTINATION_LIMIT } from './_planner-route-matrix.js';
import { createHash } from 'node:crypto';
import admin from 'firebase-admin';
import { boundedCacheExpiry, consumeDailyBudget, recordCostEvent } from './_cost-controls.js';
import { addTransitStops, chooseTransitRoute } from './_transit-stops.js';
import { parseServiceAccount } from './_firebase-service-account.js';
import { safePublicError } from './_public-errors.js';

const GOOGLE_DETAILS_URL = 'https://places.googleapis.com/v1/places';
const GOOGLE_NEARBY_URL = 'https://places.googleapis.com/v1/places:searchNearby';
const GOOGLE_ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GOOGLE_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const CACHE_TTL_MS = 15 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 30 * 60 * 1000;
const VALID_PLACE_ID = /^[A-Za-z0-9_-]{8,256}$/;
const searchCache = new Map();
const inFlightSearches = new Map();
const inFlightProfiles = new Map();

function hasPhotoReferences(results) {
  return Array.isArray(results) && results.some((result) =>
    Array.isArray(result?.photoNames)
      && result.photoNames.some((photo) => typeof photo?.name === 'string' && photo.name.length > 0),
  );
}

const TFL_CACHE_TTL_MS = 60_000;
    const TFL_DEPARTURE_CACHE_LIMIT = 300;
    const tflDepartureCache = new Map();
    const inFlightTflDepartures = new Map();

    function normalizeTransitLabel(value) {
    return String(value || '')
      .toLocaleLowerCase('en-GB')
      .replace(/\b(underground|station|line)\b/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .replace(/\s+/g, ' ');
    }

    async function fetchTflLiveDeparture(step) {
    if (!step.departureStop || !step.lineName || !step.departureTime || (!step.headsign && !step.arrivalStop)) return null;
    const stationSearchUrl = new URL('https://api.tfl.gov.uk/StopPoint/Search/' + encodeURIComponent(step.departureStop));
    const modes = step.vehicleType === 'BUS' ? ['bus'] : step.vehicleType === 'FERRY' ? ['river-bus'] :
      ['tube', 'overground', 'elizabeth-line', 'dlr', 'national-rail'];
    stationSearchUrl.searchParams.set('modes', modes.join(','));
    stationSearchUrl.searchParams.set('maxResults', '5');
    const stationResponse = await fetch(stationSearchUrl, { signal: AbortSignal.timeout(4_000) });
    if (!stationResponse.ok) return null;
    const stationPayload = await stationResponse.json().catch(() => null);
    const expectedStation = normalizeTransitLabel(step.departureStop);
    const station = stationPayload?.matches?.find((match) =>
      match.id && match.name && normalizeTransitLabel(match.name) === expectedStation
      && match.modes?.some((mode) => modes.includes(mode)));
    if (!station?.id) return null;

    const arrivalsResponse = await fetch(
      'https://api.tfl.gov.uk/StopPoint/' + encodeURIComponent(station.id) + '/Arrivals',
      { signal: AbortSignal.timeout(4_000) },
    );
    if (!arrivalsResponse.ok) return null;
    const arrivals = await arrivalsResponse.json().catch(() => null);
    if (!Array.isArray(arrivals)) return null;

    const expectedLine = normalizeTransitLabel(step.lineName);
    const expectedDirections = [step.headsign, step.arrivalStop].filter(Boolean).map(normalizeTransitLabel);
    const estimatedDeparture = Date.parse(step.departureTime);
    if (!Number.isFinite(estimatedDeparture)) return null;
    const now = Date.now();
    const candidates = arrivals.flatMap((arrival) => {
      if (!arrival.lineName || normalizeTransitLabel(arrival.lineName) !== expectedLine || !arrival.expectedArrival) return [];
      const direction = normalizeTransitLabel(arrival.towards || arrival.destinationName || '');
      if (!direction || !expectedDirections.includes(direction)) return [];
      const expectedArrivalMs = Date.parse(arrival.expectedArrival);
      if (!Number.isFinite(expectedArrivalMs) || expectedArrivalMs < now - 60_000
        || Math.abs(expectedArrivalMs - estimatedDeparture) > 10 * 60_000) return [];
      return [{ value: arrival.expectedArrival, distance: Math.abs(expectedArrivalMs - estimatedDeparture) }];
    });
    candidates.sort((a, b) => a.distance - b.distance);
    return candidates[0] ? { departureTime: candidates[0].value, updatedAt: new Date().toISOString() } : null;
    }

    function getTflLiveDeparture(step) {
    const key = [
      normalizeTransitLabel(step.departureStop || ''),
      normalizeTransitLabel(step.lineName || ''),
      normalizeTransitLabel(step.headsign || step.arrivalStop || ''),
      String(step.departureTime || '').slice(0, 16),
    ].join('|');
    const cached = tflDepartureCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    const active = inFlightTflDepartures.get(key);
    if (active) return active;
    const request = fetchTflLiveDeparture(step)
      .then((value) => {
        if (tflDepartureCache.size >= TFL_DEPARTURE_CACHE_LIMIT) {
          const oldestKey = tflDepartureCache.keys().next().value;
          if (oldestKey) tflDepartureCache.delete(oldestKey);
        }
        tflDepartureCache.set(key, { expiresAt: Date.now() + TFL_CACHE_TTL_MS, value });
        return value;
      })
      .catch(() => null)
      .finally(() => inFlightTflDepartures.delete(key));
    inFlightTflDepartures.set(key, request);
    return request;
    }

let _db = null;
let _dbTried = false;
let _dbFailure = 'not_initialized';

export function sharedStorageFailure() { return _dbFailure; }

export function db() {
  if (_dbTried) return _db;
  _dbTried = true;
  try {
    if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
      _dbFailure = 'FIREBASE_SERVICE_ACCOUNT_missing';
      return (_db = null);
    }
    if (!admin.apps.length) {
      const account = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
      admin.initializeApp({
        credential: admin.credential.cert(account),
      });
    }
    _db = admin.firestore();
    _dbFailure = '';
  } catch (error) {
    _dbFailure = /^FIREBASE_SERVICE_ACCOUNT_/.test(error?.code || '') ? error.code
      : error instanceof SyntaxError ? 'FIREBASE_SERVICE_ACCOUNT_invalid_JSON'
      : error?.code === 'app/invalid-credential' ? 'FIREBASE_SERVICE_ACCOUNT_invalid_certificate'
        : 'Firebase_initialization_failed';
    _db = null;
  }
  return _db;
}

function sharedCacheId(value) {
  return createHash('sha256').update(value).digest('base64url');
}

export async function readSharedCache(collection, key, ttlMs) {
  const store = db();
  if (!store) return null;
  try {
    const snapshot = await store.collection(collection).doc(sharedCacheId(key)).get();
    if (!snapshot.exists) return null;
    const data = snapshot.data();
    if (!data || Date.now() - Number(data.ts || 0) >= ttlMs) return null;
    return { value: data.value ?? null, ts: Number(data.ts) };
  } catch {
    return null;
  }
}

export async function writeSharedCache(collection, key, value) {
  const store = db();
  if (!store) return;
  try {
    await store.collection(collection).doc(sharedCacheId(key)).set({
      ts: Date.now(),
      value,
    });
  } catch {
    // Live venue delivery must not depend on Firestore availability.
  }
}

const PROFILE_FIELD_MASK = [
  'photos.name',
  'photos.authorAttributions',
  'id',
  'displayName',
  'formattedAddress',
  'primaryType',
  'rating',
  'userRatingCount',
  'priceLevel',
  'currentOpeningHours',
  'utcOffsetMinutes',
  'nationalPhoneNumber',
  'websiteUri',
  'editorialSummary',
  'location',
  'allowsDogs',
  'delivery',
  'dineIn',
  'goodForChildren',
  'goodForGroups',
  'liveMusic',
  'outdoorSeating',
  'reservable',
  'servesBeer',
  'servesBreakfast',
  'servesBrunch',
  'servesCocktails',
  'servesCoffee',
  'servesVegetarianFood',
  'servesWine',
  'takeout',
].join(',');

function requestError(message, status = 502) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function apiKey() {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) throw requestError('Google venue services are not configured.', 503);
  return key;
}

function formatPlaceType(value) {
  return String(value || 'venue')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function isHospitalityType(value) {
  return /restaurant|cafe|bar|pub|night_club|food_court|meal_takeaway/i.test(String(value || ''));
}

function formatPriceLevel(value) {
  return {
    PRICE_LEVEL_FREE: 'Free',
    PRICE_LEVEL_INEXPENSIVE: '£',
    PRICE_LEVEL_MODERATE: '££',
    PRICE_LEVEL_EXPENSIVE: '£££',
    PRICE_LEVEL_VERY_EXPENSIVE: '££££',
  }[value] || null;
}

function getTodayHours(place) {
  const descriptions = place.currentOpeningHours?.weekdayDescriptions;
  if (!Array.isArray(descriptions) || descriptions.length === 0) return null;
  const offsetMinutes = Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : 0;
  const localDay = new Date(Date.now() + offsetMinutes * 60_000).getUTCDay();
  const mondayFirstIndex = (localDay + 6) % 7;
  return descriptions[mondayFirstIndex] || null;
}

async function googleJson(url, options, fallbackMessage, budgetKind = null, budgetStore = null) {
  // Places availability is governed by Google Cloud quotas, not a second
  // Firestore counter. Keep the separate Routes safety budget in place.
  if (budgetKind === 'routes') {
    const limit = process.env.PANDA_DAILY_ROUTES_LIMIT;
    const budget = await consumeDailyBudget(budgetStore || db(), budgetKind, limit);
    if (!budget.allowed) {
      throw requestError(fallbackMessage, budget.reason === 'limit' ? 429 : 503);
    }
  }
  const {
    timeoutMs = 10_000,
    signal: parentSignal,
    ...requestOptions
  } = options;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutSignal])
    : timeoutSignal;
  const response = await fetch(url, {
    ...requestOptions,
    signal,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw requestError(
      payload?.error?.message || fallbackMessage,
      response.status === 429 ? 429 : response.status === 404 ? 404 : 502,
    );
  }
  return payload;
}

export function applyVenueGuard(req, res, {
  limit = true,
  rateLimitBucket = 'partner-venue-reads',
  maxPerWindow = PARTNER_MAX_PER_MINUTE,
} = {}) {
  return applyGuard(req, res, {
    methods: ['GET', 'OPTIONS'],
    limit,
    rateLimitBucket,
    maxPerWindow,
  });
}

export function isValidPlaceId(value) {
  return typeof value === 'string' && VALID_PLACE_ID.test(value);
}

export function readCoordinates(query) {
  const latitude = Number(query.latitude);
  const longitude = Number(query.longitude);
  if (
    !Number.isFinite(latitude)
    || !Number.isFinite(longitude)
    || latitude < -90
    || latitude > 90
    || longitude < -180
    || longitude > 180
  ) {
    return null;
  }
  return { latitude, longitude };
}

export function sendVenueError(res, error, fallbackMessage) {
  const result = safePublicError(error?.status, fallbackMessage);
  res.status(result.status).json(result.body);
}

export async function searchVenueListings(query, locationBias = null, {
  ttlMs = SEARCH_CACHE_TTL_MS,
  rankByDistance = false,
  signal,
  timeoutMs = 10_000,
  biasRadiusMeters = 8_000,
  bypassCache = false,
  budgetStore = null,
  includePhotos = true,
} = {}) {
  const normalized = [
    (ttlMs === SEARCH_CACHE_TTL_MS ? 'planner-facts-v3' : `curated-facts-v1:${ttlMs}`) +
      (rankByDistance ? ':distance' : '') +
      (biasRadiusMeters === 8_000 ? '' : `:bias:${biasRadiusMeters}`),
    includePhotos ? 'include-photos' : 'no-photos',
    query.trim().toLocaleLowerCase('en-GB'),
    locationBias?.latitude?.toFixed(3) || '',
    locationBias?.longitude?.toFixed(3) || '',
  ].join(':');
  const cached = bypassCache ? null : searchCache.get(normalized);
  if (!bypassCache && cached && cached.expiresAt > Date.now()
      && !hasPhotoReferences(cached.results)) return cached.results;
  if (cached && hasPhotoReferences(cached.results)) searchCache.delete(normalized);
  const shared = bypassCache ? null : await readSharedCache('venue_search_cache_v1', normalized, ttlMs);
  if (!bypassCache && Array.isArray(shared?.value) && !hasPhotoReferences(shared.value)) {
    recordCostEvent('venue_search_cache_hit', { layer: 'firestore' });
    searchCache.set(normalized, {
      results: shared.value,
      expiresAt: boundedCacheExpiry(
        Date.now(),
        CACHE_TTL_MS,
        shared.ts,
        ttlMs,
      ),
    });
    return shared.value;
  }
  if (!bypassCache && inFlightSearches.has(normalized)) return inFlightSearches.get(normalized);
  const request = (async () => {

  if (locationBias && /\bnear me\b/i.test(query)) {
    const nearbyPayload = await googleJson(
      GOOGLE_NEARBY_URL,
      {
        method: 'POST',
        signal,
        timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey(),
          'X-Goog-FieldMask': [
            'places.id',
            'places.displayName',
            'places.formattedAddress',
            'places.location',
            'places.priceLevel',
            'places.rating',
            'places.userRatingCount',
            'places.primaryType',
            'places.currentOpeningHours',
            ...(includePhotos ? ['places.photos'] : []),
          ].join(','),
        },
        body: JSON.stringify({
          includedTypes: /night.?club|disco|late.?night/i.test(query) ? ['night_club', 'bar'] : ['restaurant', 'cafe', 'bar', 'pub'],
          maxResultCount: 20,
          rankPreference: 'DISTANCE',
          languageCode: 'en-GB',
          regionCode: 'GB',
          locationRestriction: {
            circle: {
              center: locationBias,
              radius: 5000,
            },
          },
        }),
      },
      'Google nearby venue search is unavailable right now.',
      'places',
      budgetStore,
    );
    const nearbyResults = (nearbyPayload.places || []).flatMap((place) =>
      place?.id && place?.displayName?.text && place?.formattedAddress && isHospitalityType(place.primaryType)
        ? [{
            id: place.id,
            name: place.displayName.text,
            address: place.formattedAddress,
            category: formatPlaceType(place.primaryType),
            price: formatPriceLevel(place.priceLevel),
            rating: place.rating ?? null,
            ratingCount: place.userRatingCount ?? 0,
            openNow: place.currentOpeningHours?.openNow ?? null,
            todayHours: getTodayHours(place),
            ...(includePhotos ? { photoNames: (place.photos || []).slice(0, 10).map(photo => ({
              name: photo.name,
              attribution: (photo.authorAttributions || []).map(author => author.displayName).filter(Boolean).join(' · '),
            })) } : {}),
            latitude: place.location?.latitude ?? null,
            longitude: place.location?.longitude ?? null,
          }]
        : [],
    );
    if (nearbyResults.length) {
      if (!bypassCache) {
        if (!hasPhotoReferences(nearbyResults)) {
          searchCache.set(normalized, { results: nearbyResults, expiresAt: Date.now() + CACHE_TTL_MS });
          await writeSharedCache('venue_search_cache_v1', normalized, nearbyResults);
        }
      }
      return nearbyResults;
    }
  }

  const payload = await googleJson(
    GOOGLE_SEARCH_URL,
    {
      method: 'POST',
      signal,
      timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey(),
        'X-Goog-FieldMask': [
          'places.id',
          'places.displayName',
          'places.formattedAddress',
          'places.location',
          'places.priceLevel',
          'places.rating',
          'places.userRatingCount',
          'places.primaryType',
          'places.currentOpeningHours',
          ...(includePhotos ? ['places.photos'] : []),
        ].join(','),
      },
      body: JSON.stringify({
        textQuery: query,
        regionCode: 'GB',
        languageCode: 'en-GB',
        pageSize: 20,
        ...(rankByDistance && locationBias ? { rankPreference: 'DISTANCE' } : {}),
        ...(locationBias
          ? {
              locationBias: {
                circle: {
                  center: locationBias,
                  radius: biasRadiusMeters,
                },
              },
            }
          : {}),
      }),
    },
    'Google venue search is unavailable right now.',
    'places',
    budgetStore,
  );

  const results = (payload.places || []).flatMap((place) =>
    place?.id && place?.displayName?.text && place?.formattedAddress && isHospitalityType(place.primaryType)
      ? [{
          id: place.id,
          name: place.displayName.text,
          address: place.formattedAddress,
          category: formatPlaceType(place.primaryType),
          price: formatPriceLevel(place.priceLevel),
          rating: place.rating ?? null,
          ratingCount: place.userRatingCount ?? 0,
          openNow: place.currentOpeningHours?.openNow ?? null,
          todayHours: getTodayHours(place),
          ...(includePhotos ? { photoNames: (place.photos || []).slice(0, 10).map(photo => ({
            name: photo.name,
            attribution: (photo.authorAttributions || []).map(author => author.displayName).filter(Boolean).join(' · '),
          })) } : {}),
          latitude: place.location?.latitude ?? null,
          longitude: place.location?.longitude ?? null,
        }]
      : [],
  );
  if (!bypassCache && !hasPhotoReferences(results)) {
    searchCache.set(normalized, { results, expiresAt: Date.now() + CACHE_TTL_MS });
    await writeSharedCache('venue_search_cache_v1', normalized, results);
  }
  return results;
  })();
  if (bypassCache) return request;
  inFlightSearches.set(normalized, request);
  try {
    return await request;
  } finally {
    inFlightSearches.delete(normalized);
  }
}

export async function getVenueProfile(placeId) {
  if (inFlightProfiles.has(placeId)) return inFlightProfiles.get(placeId);
  const request = (async () => {

  let place;
  try {
    place = await googleJson(
      GOOGLE_DETAILS_URL + '/' + encodeURIComponent(placeId),
      {
        headers: {
          'X-Goog-Api-Key': apiKey(),
          'X-Goog-FieldMask': PROFILE_FIELD_MASK,
        },
      },
      'Google venue details are unavailable right now.',
      'places',
    );
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
  if (!place?.id || !place?.displayName?.text || !place?.formattedAddress) return null;

  const supportedHighlights = [
    ['liveMusic', 'live-music', 'Live music'],
    ['outdoorSeating', 'outdoor-seating', 'Outdoor seating'],
    ['servesCocktails', 'cocktails', 'Cocktails'],
    ['servesBeer', 'beer', 'Beer served'],
    ['servesWine', 'wine', 'Wine served'],
    ['reservable', 'reservations', 'Reservations'],
    ['goodForGroups', 'groups', 'Good for groups'],
    ['goodForChildren', 'children', 'Good for children'],
    ['allowsDogs', 'dogs', 'Dogs allowed'],
    ['servesVegetarianFood', 'vegetarian', 'Vegetarian options'],
    ['servesBreakfast', 'breakfast', 'Breakfast'],
    ['servesBrunch', 'brunch', 'Brunch'],
    ['servesCoffee', 'coffee', 'Coffee'],
    ['delivery', 'delivery', 'Delivery'],
    ['takeout', 'takeaway', 'Takeaway'],
    ['dineIn', 'dine-in', 'Dine-in'],
  ];

  const profile = {
    photoNames: (place.photos || []).slice(0, 10).map(photo => ({
      name: photo.name,
      attribution: (photo.authorAttributions || []).map(author => author.displayName).filter(Boolean).join(' · '),
    })),
    id: place.id,
    name: place.displayName.text,
    address: place.formattedAddress,
    primaryType: formatPlaceType(place.primaryType),
    rating: typeof place.rating === 'number' ? place.rating : null,
    ratingCount: typeof place.userRatingCount === 'number' ? place.userRatingCount : null,
    price: formatPriceLevel(place.priceLevel),
    openNow:
      typeof place.currentOpeningHours?.openNow === 'boolean'
        ? place.currentOpeningHours.openNow
        : null,
    todayHours: getTodayHours(place),
    phone: place.nationalPhoneNumber || null,
    website: place.websiteUri || null,
    editorialSummary: place.editorialSummary?.text || null,
    highlights: supportedHighlights.flatMap(([field, id, label]) =>
      place[field] === true ? [{ id, label }] : [],
    ),
    googleMapsUrl:
      'https://www.google.com/maps/place/?q=place_id:' + encodeURIComponent(place.id),
    latitude: typeof place.location?.latitude === 'number' ? place.location.latitude : null,
    longitude: typeof place.location?.longitude === 'number' ? place.location.longitude : null,
    source: 'google_places',
  };

  return profile;
  })();
  inFlightProfiles.set(placeId, request);
  try {
    return await request;
  } finally {
    inFlightProfiles.delete(placeId);
  }
}

export async function findNearestTransitStation(latitude, longitude) {
  const payload = await googleJson(
    GOOGLE_NEARBY_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey(),
        'X-Goog-FieldMask': [
          'places.id',
          'places.displayName',
          'places.formattedAddress',
          'places.location',
        ].join(','),
      },
      body: JSON.stringify({
        includedTypes: ['subway_station', 'train_station'],
        maxResultCount: 5,
        rankPreference: 'DISTANCE',
        locationRestriction: {
          circle: {
            center: { latitude, longitude },
            radius: 5_000,
          },
        },
        languageCode: 'en-GB',
      }),
    },
    'Google transit search is unavailable right now.',
    'places',
  );

  const station = (payload.places || []).find((place) =>
    Boolean(
      place?.id
      && place?.displayName?.text
      && !/^(?:(?:tube|train|rail|railway|subway|underground|transit)\s+)?station$/i.test(place.displayName.text.trim())
      && place?.formattedAddress
      && typeof place?.location?.latitude === 'number'
      && typeof place?.location?.longitude === 'number',
    ),
  );
  if (!station) return null;

  return {
    id: station.id,
    name: station.displayName.text,
    address: station.formattedAddress,
    latitude: station.location.latitude,
    longitude: station.location.longitude,
    googleMapsUrl:
      'https://www.google.com/maps/place/?q=place_id:' + encodeURIComponent(station.id),
    source: 'google_places',
  };
}

const walkingRouteCache = new Map();
function routeWaypoint(point) {
  if (point?.placeId !== undefined) {
    if (!isValidPlaceId(point.placeId)) throw requestError('Choose a valid Google venue.', 400);
    return { placeId: point.placeId };
  }
  if (!Number.isFinite(point?.latitude) || Math.abs(point.latitude) > 90 ||
      !Number.isFinite(point?.longitude) || Math.abs(point.longitude) > 180) {
    throw requestError('A valid route location is required.', 400);
  }
  return { location: { latLng: { latitude: point.latitude, longitude: point.longitude } } };
}

export async function getWalkingRoute(origin, destination, { signal, timeoutMs = 10_000, bypassCache = false } = {}) {
    const originWaypoint = routeWaypoint(origin);
    const destinationWaypoint = routeWaypoint(destination);
    const destinationKey = destinationWaypoint.placeId ||
      [destination.latitude, destination.longitude].map(value => value.toFixed(5)).join(':');
    const cacheKey = `${origin.latitude.toFixed(5)}:${origin.longitude.toFixed(5)}:${destinationKey}`;
    const cached = bypassCache ? null : walkingRouteCache.get(cacheKey);
    if (!bypassCache && cached && cached.expires > Date.now()) return cached.route;
    let payload;
    try {
      payload = await googleJson(
        GOOGLE_ROUTES_URL,
        {
          method: 'POST',
          signal,
          timeoutMs,
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey(),
            'X-Goog-FieldMask': [
              'routes.distanceMeters',
              'routes.duration',
              'routes.polyline.encodedPolyline',
              'routes.legs.steps.distanceMeters',
              'routes.legs.steps.staticDuration',
              'routes.legs.steps.travelMode',
              'routes.legs.steps.navigationInstruction.instructions',
              'routes.legs.steps.endLocation',
              'routes.legs.steps.polyline.encodedPolyline',
            ].join(','),
          },
          body: JSON.stringify({
            origin: originWaypoint,
            destination: destinationWaypoint,
            travelMode: 'WALK',
            languageCode: 'en-GB',
            units: 'METRIC',
          }),
        },
        'Google walking directions are unavailable right now.',
        'routes',
      );
    } catch (error) {
      if (error?.status === 403 || error?.status === 404) return null;
      throw error;
    }

    const route = payload.routes?.[0];
    const seconds = Number.parseFloat(String(route?.duration || '').replace(/s$/, ''));
    if (typeof route?.distanceMeters !== 'number' || !Number.isFinite(seconds)) return null;

    const steps = (route.legs || []).flatMap((leg) =>
      (leg.steps || []).flatMap((step) => {
        const stepSeconds = Number.parseFloat(String(step.staticDuration || '').replace(/s$/, ''));
        const endLocation = step.endLocation?.latLng;
        const instruction = step.navigationInstruction?.instructions?.trim();
        if (
          step.travelMode !== 'WALK'
          || typeof step.distanceMeters !== 'number'
          || !Number.isFinite(stepSeconds)
          || !instruction
          || typeof endLocation?.latitude !== 'number'
          || typeof endLocation.longitude !== 'number'
        ) return [];
        return [{
          instruction,
          distanceMeters: step.distanceMeters,
          durationMinutes: Math.max(1, Math.round(stepSeconds / 60)),
          endLocation: { latitude: endLocation.latitude, longitude: endLocation.longitude },
          ...(step.polyline?.encodedPolyline ? { polyline: step.polyline.encodedPolyline } : {}),
        }];
      }),
    );

    const walkingResult = {
      distanceMeters: route.distanceMeters,
      durationMinutes: Math.max(1, Math.ceil(seconds / 60)),
      endLocation: destinationWaypoint.placeId ? steps.at(-1)?.endLocation || null : destination,
      steps,
      ...(route.polyline?.encodedPolyline ? { polyline: route.polyline.encodedPolyline } : {}),
      source: 'google_routes',
    };
    if (!bypassCache) {
      walkingRouteCache.set(cacheKey, { route: walkingResult, expires: Date.now() + 3 * 60 * 60 * 1000 });
      if (walkingRouteCache.size > 1000) walkingRouteCache.delete(walkingRouteCache.keys().next().value);
    }
    return walkingResult;
    }



// Banging needs only a bounded travel-time proof, not a costly full detail,
// station, live departures or photo lookup for every candidate.
export async function getBangingTransitDurations(origin, destinations, { signal, timeoutMs = 10_000 } = {}) {
  if (!destinations.length || destinations.length > 50) throw requestError('Invalid Banging route batch.', 400);
  recordCostEvent('banging_transit_matrix', { elements: destinations.length });
  const payload = await googleJson(
    'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
    {
      method: 'POST',
      signal,
      timeoutMs,
      headers: {
        'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey(),
        'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,condition,status',
      },
      body: JSON.stringify({
        origins: [{ waypoint: { location: { latLng: origin } } }],
        destinations: destinations.map(destination => ({ waypoint: routeWaypoint(destination) })),
        travelMode: 'TRANSIT', departureTime: new Date().toISOString(),
      }),
    },
    'Banging public transport verification is unavailable.',
    'routes',
  );
  if (!Array.isArray(payload)) throw requestError('Invalid public transport response.');
  return destinations.map((_, index) => {
    const element = payload.find(item => Number(item.originIndex || 0) === 0 && Number(item.destinationIndex || 0) === index);
    const seconds = Number.parseFloat(String(element?.duration || '').replace(/s$/, ''));
    return element?.condition === 'ROUTE_EXISTS' && !element.status?.code && Number.isFinite(seconds) && seconds > 0
      ? Math.ceil(seconds / 60) : null;
  });
}

export async function getPlannerRouteDurations(origin, destinationIds, travelMode, { signal, timeoutMs = 10_000 } = {}) {
  if (
    !Array.isArray(destinationIds)
    || destinationIds.length < 1
    || destinationIds.length > PLANNER_ROUTE_DESTINATION_LIMIT
    || destinationIds.some((placeId) => !isValidPlaceId(placeId))
    || !['WALK', 'TRANSIT', 'DRIVE'].includes(travelMode)
  ) throw requestError('Invalid Planner route request.', 400);

  const originWaypoint = routeWaypoint(origin);
  const destinations = destinationIds.map((placeId) => ({ waypoint: { placeId } }));
  recordCostEvent('planner_route_matrix', { elements: destinations.length });
  const payload = await googleJson(
    'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
    {
      method: 'POST',
      signal,
      timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey(),
        'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,condition,status',
      },
      body: JSON.stringify({
        origins: [{ waypoint: originWaypoint }],
        destinations,
        travelMode,
        ...(travelMode === 'DRIVE'
          ? { routingPreference: 'TRAFFIC_AWARE', departureTime: new Date().toISOString() }
          : travelMode === 'TRANSIT' ? { departureTime: new Date().toISOString() } : {}),
      }),
    },
    'Planner route verification is unavailable right now.',
    'routes',
  );
  return plannerRouteMatrixDurations(payload, destinationIds);
}


export async function getTransitRoute(origin, destination, { includeLive = true, maxMinutes = Infinity, signal } = {}) {
    const requestedDepartureTime = new Date().toISOString();
    let payload;
    try {
      payload = await googleJson(
        GOOGLE_ROUTES_URL,
        {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey(),
            'X-Goog-FieldMask': [
              'routes.distanceMeters',
              'routes.duration',
              'routes.polyline.encodedPolyline',
              'routes.legs.steps.distanceMeters',
              'routes.legs.steps.staticDuration',
              'routes.legs.steps.travelMode',
              'routes.legs.steps.navigationInstruction.instructions',
              'routes.legs.steps.endLocation',
              'routes.legs.steps.polyline.encodedPolyline',
              'routes.legs.steps.transitDetails.stopDetails',
              'routes.legs.steps.transitDetails.stopCount',
              'routes.legs.steps.transitDetails.stopDetails.departureTime',
              'routes.legs.steps.transitDetails.stopDetails.arrivalTime',
              'routes.legs.steps.transitDetails.headsign',
              'routes.legs.steps.transitDetails.transitLine.name',
              'routes.legs.steps.transitDetails.transitLine.nameShort',
              'routes.legs.steps.transitDetails.transitLine.vehicle.type',
            ].join(','),
          },
          body: JSON.stringify({
            origin: routeWaypoint(origin),
            destination: routeWaypoint(destination),
            travelMode: 'TRANSIT',
            departureTime: requestedDepartureTime,
            computeAlternativeRoutes: true,
            languageCode: 'en-GB',
            units: 'METRIC',
          }),
        },
        'Google public transport directions are unavailable right now.',
        'routes',
      );
    } catch (error) {
      if (error?.status === 403 || error?.status === 404) return null;
      throw error;
    }

    const routes = (payload.routes || []).filter((candidate) => {
      const duration = Number.parseFloat(String(candidate?.duration || '').replace(/s$/, ''));
      return typeof candidate?.distanceMeters === 'number' && Number.isFinite(duration);
    });
    const route = chooseTransitRoute(routes, maxMinutes);
    const seconds = Number.parseFloat(String(route?.duration || '').replace(/s$/, ''));
    if (!route || !Number.isFinite(seconds)) return null;

    let steps = (route.legs || []).flatMap((leg) =>
      (leg.steps || []).flatMap((step) => {
        const mode = step.travelMode === 'TRANSIT' ? 'TRANSIT' : step.travelMode === 'WALK' ? 'WALK' : null;
        if (!mode || typeof step.distanceMeters !== 'number') return [];
        const stepSeconds = Number.parseFloat(String(step.staticDuration || '').replace(/s$/, ''));
        if (!Number.isFinite(stepSeconds)) return [];
        const transit = step.transitDetails;
        const stopDetails = transit?.stopDetails;
        const lineName = transit?.transitLine?.nameShort || transit?.transitLine?.name || null;
        const departureStop = stopDetails?.departureStop?.name || null;
        const arrivalStop = stopDetails?.arrivalStop?.name || null;
        const instruction = mode === 'TRANSIT'
          ? [
              lineName ? 'Take ' + lineName : 'Take public transport',
              transit?.headsign ? 'towards ' + transit.headsign : '',
              departureStop && arrivalStop ? 'from ' + departureStop + ' to ' + arrivalStop : '',
            ].filter(Boolean).join(' ')
          : step.navigationInstruction?.instructions || 'Walk to the next stop';
        const departureCoordinates = stopDetails?.departureStop?.location?.latLng;
        const arrivalCoordinates = stopDetails?.arrivalStop?.location?.latLng;
        const endLocation = step.endLocation?.latLng;
        return [{
          mode,
          vehicleType: transit?.transitLine?.vehicle?.type || null,
          stopCount: transit?.stopCount ?? null,
          instruction,
          durationMinutes: Math.max(1, Math.round(stepSeconds / 60)),
          distanceMeters: step.distanceMeters,
          lineName,
          headsign: transit?.headsign || null,
          departureStop,
          arrivalStop,
          ...(stopDetails?.departurePlatform ? { departurePlatform: stopDetails.departurePlatform } : {}),
          ...(stopDetails?.arrivalPlatform ? { arrivalPlatform: stopDetails.arrivalPlatform } : {}),
          ...(stopDetails?.departureTime ? { departureTime: stopDetails.departureTime } : {}),
          ...(stopDetails?.arrivalTime ? { arrivalTime: stopDetails.arrivalTime } : {}),
          ...(typeof departureCoordinates?.latitude === 'number' && typeof departureCoordinates.longitude === 'number'
            ? { departureLocation: { latitude: departureCoordinates.latitude, longitude: departureCoordinates.longitude } }
            : {}),
          ...(typeof arrivalCoordinates?.latitude === 'number' && typeof arrivalCoordinates.longitude === 'number'
            ? { arrivalLocation: { latitude: arrivalCoordinates.latitude, longitude: arrivalCoordinates.longitude } }
            : {}),
          ...(typeof endLocation?.latitude === 'number' && typeof endLocation.longitude === 'number'
            ? { endLocation: { latitude: endLocation.latitude, longitude: endLocation.longitude } }
            : {}),
          ...(step.polyline?.encodedPolyline ? { polyline: step.polyline.encodedPolyline } : {}),
          timingSource: 'google_estimate',
        }];
      }),
    );
    if (!steps.length || !steps.some((step) => step.mode === 'TRANSIT')) return null;

    let timingSource = 'google_estimate';
    if (includeLive && origin.latitude >= 51.25 && origin.latitude <= 51.75 && origin.longitude >= -0.6 && origin.longitude <= 0.35) {
      const firstTransitIndex = steps.findIndex((step) => step.mode === 'TRANSIT');
      const liveDeparture = await getTflLiveDeparture(steps[firstTransitIndex]).catch(() => null);
      if (liveDeparture && Date.now() - Date.parse(liveDeparture.updatedAt) < TFL_CACHE_TTL_MS) {
        steps = steps.map((step, index) => index === firstTransitIndex
          ? { ...step, liveDepartureTime: liveDeparture.departureTime, liveUpdatedAt: liveDeparture.updatedAt }
          : step);
        timingSource = 'tfl_live';
      }
    }
    if (includeLive) steps = await Promise.all(steps.map(addTransitStops));
    const updatedAt = new Date().toISOString();
    return {
      durationMinutes: Math.max(1, Math.round(seconds / 60)),
      distanceMeters: route.distanceMeters,
      steps,
      ...(route.polyline?.encodedPolyline ? { polyline: route.polyline.encodedPolyline } : {}),
      updatedAt,
      timingSource,
      source: 'google_routes',
    };
    }
