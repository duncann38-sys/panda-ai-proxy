import { createHash } from 'node:crypto';
import { discoveryDailyLimit } from './_index-budget.js';

// These are Pro search fields. Photo references do not fetch image bytes.
// No rating, hours, price, reviews, contact or Atmosphere fields on this path.
export const DISCOVERY_FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.location',
  'places.primaryType', 'places.types', 'places.photos.name',
  'places.photos.authorAttributions', 'nextPageToken',
].join(',');
export const DISCOVERY_NEARBY_FIELDS = DISCOVERY_FIELDS.split(',').filter(field => field !== 'nextPageToken').join(',');
export const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
// This records an operator's verified agreement; it does not create permission.
// Keep this false until Google has approved the fields, cross-user reuse and
// physical retention/cleanup behaviour in writing.
export function sharedDiscoveryCacheApproved(env = {}) {
  return env.PANDA_GOOGLE_SHARED_DISCOVERY_CACHE_APPROVED === 'true'
    && typeof env.PANDA_GOOGLE_SHARED_DISCOVERY_CACHE_APPROVAL_REFERENCE === 'string'
    && env.PANDA_GOOGLE_SHARED_DISCOVERY_CACHE_APPROVAL_REFERENCE.trim().length > 0;
}
const SEARCHES = 'discovery_cover_searches_v1';
const VENUES = 'discovery_cover_venues_v1';

export function distanceMeters(a, b) {
  const rad = n => n * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

export function discoveryRequest(body) {
  const lat = Number(body.location?.lat), lng = Number(body.location?.lng);
  if (body.location?.lat == null || body.location?.lng == null
      || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw Object.assign(new Error('A valid discovery location is required.'), { status: 400 });
  }
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (query.length < 2 || query.length > 160 || Array.isArray(body.queries)) {
    throw Object.assign(new Error('Use one discovery query per request.'), { status: 400 });
  }
  const searchMode = body.searchMode ?? 'text';
  if (searchMode !== 'text' && searchMode !== 'nearby') {
    throw Object.assign(new Error('Use text or nearby discovery mode.'), { status: 400 });
  }
  const rawTypes = body.includedTypes;
  if (rawTypes !== undefined && (!Array.isArray(rawTypes) || rawTypes.length > 50
      || rawTypes.some(type => typeof type !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/i.test(type)))) {
    throw Object.assign(new Error('Nearby search requires up to 50 valid Google place types.'), { status: 400 });
  }
  const includedTypes = [...new Set((rawTypes || []).map(type => type.toLowerCase()))];
  const includedType = body.includedType === undefined ? '' : String(body.includedType).toLowerCase();
  if (includedType && !/^[a-z][a-z0-9_]{0,79}$/.test(includedType)) {
    throw Object.assign(new Error('Invalid Google place type.'), { status: 400 });
  }
  const radius = Number(body.radius_meters ?? (body.expansionRingKm ? Number(body.expansionRingKm) * 1000 + 1500 : 6000));
  if (!Number.isFinite(radius) || radius < 100 || radius > 25000) {
    throw Object.assign(new Error('Invalid discovery radius.'), { status: 400 });
  }
  const pageToken = typeof body.pageToken === 'string' ? body.pageToken : '';
  if (pageToken.length > 2000) throw Object.assign(new Error('Invalid page token.'), { status: 400 });
  if (searchMode === 'nearby' && (!includedTypes.length || pageToken || includedType)) {
    throw Object.assign(new Error('Nearby search requires includedTypes and does not accept page tokens.'), { status: 400 });
  }
  if (searchMode === 'text' && includedTypes.length) {
    throw Object.assign(new Error('Text Search accepts one includedType, not an includedTypes array.'), { status: 400 });
  }
  return { lat, lng, query, radius, pageToken, searchMode, includedType, includedTypes };
}

export function discoveryKey(request) {
  return createHash('sha256').update(JSON.stringify([
    'cover-v2', request.searchMode, request.query.toLowerCase(), request.includedType,
    [...request.includedTypes].sort(), request.lat.toFixed(3), request.lng.toFixed(3), request.radius, request.pageToken,
  ])).digest('hex');
}

export function coverVenue(place) {
  const photo = place.photos?.[0];
  if (!place.id || !place.displayName?.text || !Number.isFinite(place.location?.latitude)
      || !Number.isFinite(place.location?.longitude)) return null;
  return {
    id: place.id, name: place.displayName.text,
    address: place.formattedAddress || '', fullAddress: place.formattedAddress || '',
    lat: place.location.latitude, lng: place.location.longitude,
    type: String(place.primaryType || 'venue').replaceAll('_', ' '),
    primaryType: place.primaryType || '', types: place.types || [],
    photoName: photo?.name || '', photoCount: photo?.name ? 1 : 0,
    photoAttribution: (photo?.authorAttributions || []).map(a => a.displayName).filter(Boolean).join(' · '),
    sourceAttribution: 'Google Maps', detailsDeferred: true,
  };
}

function located(venues, request) {
  return venues.filter(v => Number.isFinite(v.lat) && Number.isFinite(v.lng))
    .map(v => ({ ...v, distanceMeters: Math.round(distanceMeters(request, v)) }))
    .filter(v => v.distanceMeters <= request.radius)
    .sort((a, b) => a.distanceMeters - b.distanceMeters);
}

function fresh(timestamp, now) {
  return Number.isFinite(timestamp) && timestamp <= now && now - timestamp < DISCOVERY_TTL_MS;
}

function isGoogleVenue(venue) {
  return Boolean(venue && typeof venue.id === 'string'
    && !venue.id.startsWith('osm:')
    && !/openstreetmap/i.test(String(venue.source || ''))
    && !/openstreetmap/i.test(String(venue.sourceAttribution || '')));
}

function hasGooglePhotoReferences(venues) {
  const fields = ['photoName', 'photoNames', 'photoAttribution', 'photoAttributions', 'photoCount', 'primaryPhotoPath'];
  return Array.isArray(venues) && venues.some(venue =>
    fields.some(field => venue?.[field] !== undefined && venue?.[field] !== null),
  );
}

function withoutGooglePhotoReferences(venue) {
  const safeVenue = { ...venue };
  delete safeVenue.photoName;
  delete safeVenue.photoNames;
  delete safeVenue.photoAttribution;
  delete safeVenue.photoAttributions;
  delete safeVenue.photoCount;
  delete safeVenue.primaryPhotoPath;
  return safeVenue;
}

// Separate from partner records: Google refreshes must never overwrite billing,
// paid placement, owner-supplied content or enrollment documents.
export function createDiscoveryService({
  store, apiKey, consumeBudget, fetchImpl = fetch, now = Date.now, warn = console.warn,
  persistFullContent = false, indexIdentities, readIndex,
}) {
  const pending = new Map();
  const memory = new Map();

  async function localFallback(request, reason) {
    if (!persistFullContent) {
      return {
        venues: [], nextPageToken: null, cached: false,
        quotaExceeded: reason === 'quota', dataMode: 'unavailable',
        fallbackReason: reason,
      };
    }
    const candidates = new Map();
    for (const entry of memory.values()) {
      if (fresh(entry.ts, now())) {
        for (const venue of entry.venues) {
          if (isGoogleVenue(venue)) candidates.set(venue.id, {
            ...withoutGooglePhotoReferences(venue), cachedAt: entry.ts,
          });
        }
      }
    }
    if (store) {
      try {
        // Latitude bounds plus an exact distance check also handles the dateline.
        // No unrelated neighborhood is substituted when this location is empty.
        const delta = request.radius / 111000;
        const snapshot = await store.collection(VENUES)
          .where('lat', '>=', Math.max(-90, request.lat - delta))
          .where('lat', '<=', Math.min(90, request.lat + delta))
          .limit(300).get();
        for (const doc of snapshot.docs) {
          const data = doc.data();
          if (fresh(data.last_updated, now()) && isGoogleVenue(data.venue)) {
            const safeVenue = withoutGooglePhotoReferences(data.venue);
            if (hasGooglePhotoReferences([data.venue])) {
              try {
                void store.collection(VENUES).doc(doc.id)
                  .set({ venue: safeVenue }, { merge: true }).catch(() => {});
              } catch { /* Legacy cache cleanup must not delay live discovery. */ }
            }
            candidates.set(doc.id, { ...safeVenue, cachedAt: data.last_updated });
          }
        }
      } catch { warn('Discovery local fallback storage unavailable.'); }
    }
    const venues = located([...candidates.values()], request);
    // Filter category fallbacks rather than silently substituting unrelated venues.
    const terms = request.query.toLowerCase().replace(/\b(near me|nearby|restaurants?|venues?|in)\b/g, ' ').trim().split(/\s+/).filter(Boolean);
    const matches = request.searchMode === 'nearby'
      ? venues.filter(v => (v.types || []).some(type => request.includedTypes.includes(String(type).toLowerCase())))
      : terms.length ? venues.filter(v => {
        const text = `${v.name} ${v.type} ${(v.types || []).join(' ')} ${v.address}`.toLowerCase().replaceAll('_', ' ');
        return terms.every(term => text.includes(term.replace(/s$/, '')));
      }) : venues;
    return { venues: matches, nextPageToken: null, cached: true, quotaExceeded: reason === 'quota',
      dataMode: matches.length ? 'cached' : 'unavailable', fallbackReason: reason };
  }

  async function run(request) {
    const key = discoveryKey(request);
    let indexedNearbyCount = 0;
    if (readIndex && store) {
      try { indexedNearbyCount = (await readIndex(request)).length; }
      catch { warn('Local identity index unavailable; live discovery remains available.'); }
    }
    let saved = persistFullContent ? memory.get(key) : null;
    if (persistFullContent && !saved && store) {
      try {
        const ref = store.collection(SEARCHES).doc(key);
        const doc = await ref.get();
        if (doc.exists) {
          const raw = doc.data();
          saved = {
            ...raw,
            venues: Array.isArray(raw?.venues) ? raw.venues.map(withoutGooglePhotoReferences) : [],
          };
          if (hasGooglePhotoReferences(raw?.venues)) {
            try { void ref.set(saved, { merge: true }).catch(() => {}); }
            catch { /* Legacy cache cleanup must not delay live discovery. */ }
          }
        }
      } catch { warn('Discovery search cache unavailable.'); }
    }
    if (saved && fresh(saved.ts, now()) && Array.isArray(saved.venues)) {
      const safeVenues = saved.venues.map(withoutGooglePhotoReferences);
      const safeEntry = { ...saved, venues: safeVenues };
      memory.set(key, safeEntry);
      return {
        venues: located(safeVenues.filter(isGoogleVenue), request),
        nextPageToken: saved.nextPageToken || null,
        cached: true,
        dataMode: 'cached',
      };
    }
    // Fail closed for paid misses if a distributed counter cannot be enforced.
    if (!store || !apiKey) return localFallback(request, 'storage_or_provider_unavailable');
    const limit = discoveryDailyLimit(process.env, now());
    const budget = await consumeBudget(store, 'places', limit);
    if (!budget.allowed) {
      warn(`Google discovery request budget reached (${budget.current}/${budget.limit}). Activating local fallback.`);
      return localFallback(request, 'quota');
    }
    if (budget.shared !== true) return localFallback(request, 'budget_storage_unavailable');
    let data;
    try {
      const nearby = request.searchMode === 'nearby';
      const googleBody = nearby ? {
        includedTypes: request.includedTypes,
        maxResultCount: 20,
        rankPreference: 'DISTANCE',
        languageCode: 'en-GB',
        locationRestriction: { circle: { center: { latitude: request.lat, longitude: request.lng }, radius: request.radius } },
      } : {
        textQuery: request.query, pageSize: 20,
        rankPreference: 'DISTANCE', languageCode: 'en-GB',
        locationBias: { circle: { center: { latitude: request.lat, longitude: request.lng }, radius: request.radius } },
        ...(request.includedType ? { includedType: request.includedType } : {}),
        ...(request.pageToken ? { pageToken: request.pageToken } : {}),
      };
      const response = await fetchImpl(nearby
        ? 'https://places.googleapis.com/v1/places:searchNearby'
        : 'https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': nearby ? DISCOVERY_NEARBY_FIELDS : DISCOVERY_FIELDS },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify(googleBody),
      });
      data = await response.json();
      if (!response.ok || data.error)
      if (!response.ok || data.error) {
        const quota = response.status === 429 || data.error?.status === 'RESOURCE_EXHAUSTED' || data.error?.code === 429;
        warn(quota ? 'Google Places quota exhausted. Activating local fallback.' : 'Google discovery provider unavailable.');
        return localFallback(request, quota ? 'quota' : 'provider_unavailable');
      }
    } catch { return localFallback(request, 'provider_unavailable'); }
    if (!Array.isArray(data.places) && data.places != null) return localFallback(request, 'provider_unavailable');
    const googleVenues = (data.places || []).map(coverVenue).filter(Boolean);
    const matchingVenues = request.searchMode === 'nearby'
      ? googleVenues.filter(venue => [...(venue.types || []), venue.primaryType].some(type => type && request.includedTypes.includes(String(type).toLowerCase())))
      : googleVenues;
    const venues = located(matchingVenues, request);
    if (!persistFullContent) {
      try { if (indexIdentities) await indexIdentities(venues); }
      catch { warn('Live discovery served, but identity indexing failed.'); }
      return {
        venues, nextPageToken: request.searchMode === 'nearby' ? null : data.nextPageToken || null, cached: false,
        dataMode: 'google', indexedNearbyCount,
      };
    }
    const ts = now();
    const entry = {
      ts,
      venues: venues.map(withoutGooglePhotoReferences),
      nextPageToken: request.searchMode === 'nearby' ? null : data.nextPageToken || null,
    };
    memory.delete(key);
    memory.set(key, entry);
    while (memory.size > 200) memory.delete(memory.keys().next().value);
    try {
      const batch = store.batch();
      batch.set(store.collection(SEARCHES).doc(key), { ...entry, expiresAt: new Date(ts + DISCOVERY_TTL_MS) });
      for (const venue of entry.venues) {
        batch.set(store.collection(VENUES).doc(venue.id), {
          venue, lat: venue.lat, lng: venue.lng, last_updated: ts,
          expiresAt: new Date(ts + DISCOVERY_TTL_MS),
        }, { merge: true });
      }
      await batch.commit();
    } catch { warn('Discovery results served, but shared cache write failed.'); }
    return { venues, nextPageToken: entry.nextPageToken, cached: false, dataMode: 'google' };
  }

  const search = async body => {
    if (Array.isArray(body.queries)) {
      if (!body.queries.length || body.queries.length > 14) {
        throw Object.assign(new Error('Choose between one and fourteen discovery queries.'), { status: 400 });
      }
      const queries = [...new Set(body.queries)];
      // Validate every input before allowing any paid request.
      queries.forEach(query => discoveryRequest({ ...body, queries: undefined, query }));
      const results = new Array(queries.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, queries.length) }, async () => {
        while (next < queries.length) {
          const index = next++;
          results[index] = await search({ ...body, queries: undefined, query: queries[index] });
        }
      }));
      const venues = new Map();
      results.forEach((result, index) => {
        for (const venue of result.venues.filter(isGoogleVenue)) {
          const existing = venues.get(venue.id);
          venues.set(venue.id, { ...venue,
            sourceQueries: [...new Set([...(existing?.sourceQueries || []), queries[index]])] });
        }
      });
      return { venues: [...venues.values()], batched: true, nextPageToken: null,
        quotaExceeded: results.some(result => result.quotaExceeded),
        dataMode: new Set(results.map(result => result.dataMode)).size === 1
          ? results[0].dataMode : 'mixed' };
    }
    const request = discoveryRequest(body), key = discoveryKey(request);
    if (pending.has(key)) return pending.get(key);
    const promise = run(request);
    pending.set(key, promise);
    try { return await promise; } finally { pending.delete(key); }
  };
  return search;
}
