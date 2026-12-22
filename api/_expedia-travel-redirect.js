import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const DAY_MS = 24 * 60 * 60 * 1000;
const EARTH_RADIUS_KM = 6371;
const MAX_PROPERTIES_PER_SEARCH = 100;
const MAX_OFFERS = 100;

export function expediaAuthorization(apiKey, sharedSecret, timestampSeconds) {
  const signature = createHash('sha512')
    .update(String(apiKey) + String(sharedSecret) + String(timestampSeconds))
    .digest('hex');
  return 'EAN APIKey=' + apiKey + ',Signature=' + signature + ',timestamp=' + timestampSeconds;
}

function parseIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

export function validateStaySearch(input, now = new Date()) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const checkinDate = parseIsoDate(body.checkin);
  const checkoutDate = parseIsoDate(body.checkout);
  if (!checkinDate || !checkoutDate) return { ok: false, code: 'invalid_dates' };
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (checkinDate < today) return { ok: false, code: 'checkin_in_past' };
  const nights = Math.round((checkoutDate.getTime() - checkinDate.getTime()) / DAY_MS);
  if (nights < 1 || nights > 28) return { ok: false, code: 'invalid_stay_length' };
  if (checkinDate.getTime() - today.getTime() > 365 * DAY_MS) return { ok: false, code: 'dates_too_far_ahead' };

  const latitude = Number(body.latitude ?? body.lat);
  const longitude = Number(body.longitude ?? body.lng);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { ok: false, code: 'invalid_location' };
  }
  const adults = Number(body.adults ?? 2);
  if (!Number.isInteger(adults) || adults < 1 || adults > 8) return { ok: false, code: 'invalid_guest_count' };
  const radiusKm = Number(body.radiusKm ?? 8);
  if (!Number.isInteger(radiusKm) || radiusKm < 1 || radiusKm > 20) return { ok: false, code: 'invalid_radius' };
  const currency = String(body.currency ?? 'GBP').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, code: 'invalid_currency' };
  const countryCode = String(body.countryCode ?? 'GB').toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) return { ok: false, code: 'invalid_country' };
  const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const sessionId = /^[A-Za-z0-9_-]{8,128}$/.test(rawSessionId) ? rawSessionId : undefined;
  return {
    ok: true,
    value: {
      checkin: body.checkin,
      checkout: body.checkout,
      nights,
      latitude,
      longitude,
      adults,
      radiusKm,
      currency,
      countryCode,
      language: 'en-GB',
      sessionId,
    },
  };
}

export function makeSearchPolygon(latitude, longitude, radiusKm, pointCount = 16) {
  const lat1 = Number(latitude) * Math.PI / 180;
  const lon1 = Number(longitude) * Math.PI / 180;
  const angularDistance = Number(radiusKm) / EARTH_RADIUS_KM;
  const ring = [];
  for (let index = 0; index < pointCount; index += 1) {
    const bearing = index * 2 * Math.PI / pointCount;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angularDistance)
      + Math.cos(lat1) * Math.sin(angularDistance) * Math.cos(bearing));
    const lon2 = lon1 + Math.atan2(
      Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(lat1),
      Math.cos(angularDistance) - Math.sin(lat1) * Math.sin(lat2),
    );
    ring.push([
      Number((lon2 * 180 / Math.PI).toFixed(6)),
      Number((lat2 * 180 / Math.PI).toFixed(6)),
    ]);
  }
  ring.push([...ring[0]]);
  return { type: 'Polygon', coordinates: [ring] };
}

function forwardedCustomerIp(req) {
  const raw = String(req?.headers?.['x-forwarded-for'] ?? '').split(',')[0].trim();
  return isIP(raw) ? raw : undefined;
}

function apiBase(environment) {
  return environment === 'production' ? 'https://api.ean.com/v3' : 'https://test.ean.com/v3';
}

function buildHeaders(config, sessionId, customerIp, nowMs) {
  const timestamp = Math.floor(nowMs / 1000);
  const headers = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
    'User-Agent': 'Panda/1.0.0',
    Authorization: expediaAuthorization(config.apiKey, config.sharedSecret, timestamp),
  };
  if (sessionId) headers['Customer-Session-Id'] = sessionId;
  if (customerIp) headers['Customer-Ip'] = customerIp;
  if (config.environment !== 'production') headers.Test = 'standard';
  return headers;
}

async function fetchJson(url, options, fetchImpl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    let payload;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) {
      const error = new Error('Expedia provider request failed');
      error.code = response.status === 429 ? 'expedia_rate_limited' : 'expedia_provider_error';
      error.status = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error('Expedia provider request timed out');
      timeoutError.code = 'expedia_timeout';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function propertyIdsFromGeography(payload) {
  const values = Array.isArray(payload) ? payload : Object.values(payload || {});
  const ids = [];
  const seen = new Set();
  for (const item of values) {
    const id = String(item?.property_id ?? '');
    if (!/^\d{1,16}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_PROPERTIES_PER_SEARCH) break;
  }
  return ids;
}

function propertyList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  return Object.values(payload);
}

function safeExpediaLink(link) {
  const raw = typeof link === 'string' ? link : link?.href;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let candidate = raw.trim();
  const tracking = new URLSearchParams(candidate).get('trackingURL');
  if (tracking) candidate = tracking;
  if (!/^https?:\/\//i.test(candidate)) {
    try { candidate = decodeURIComponent(candidate); } catch { return null; }
  }
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    const allowed = host === 'expedia.com' || host.endsWith('.expedia.com')
      || host === 'expedia.co.uk' || host.endsWith('.expedia.co.uk');
    return parsed.protocol === 'https:' && allowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function safePhotoUrl(link) {
  const raw = typeof link === 'string' ? link : link?.href;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const allowed = host === 'images.trvl-media.com' || host.endsWith('.trvl-media.com');
    return parsed.protocol === 'https:' && allowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function numericValue(amount) {
  const value = Number.parseFloat(String(amount?.value ?? ''));
  if (!Number.isFinite(value) || value <= 0) return null;
  const currency = String(amount?.currency ?? '').toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? { value, currency } : null;
}

function distanceKm(fromLat, fromLng, toLat, toLng) {
  const radians = value => value * Math.PI / 180;
  const dLat = radians(toLat - fromLat);
  const dLng = radians(toLng - fromLng);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(fromLat)) * Math.cos(radians(toLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function addressDetails(property) {
  const address = property?.address && typeof property.address === 'object' ? property.address : {};
  const location = property?.location && typeof property.location === 'object' ? property.location : {};
  const obfuscated = Boolean(address.obfuscation_required || location.obfuscation_required);
  const city = String(address.city ?? '').trim();
  const region = String(address.state_province_name ?? address.state_province_code ?? '').trim();
  const countryCode = String(address.country_code ?? '').trim();
  const parts = obfuscated
    ? [city, region, countryCode]
    : [address.line_1, address.line_2, city, region, address.postal_code, countryCode];
  const fullAddress = parts.map(value => String(value ?? '').trim()).filter(Boolean).join(', ');
  const coordinates = obfuscated ? location.obfuscated_coordinates : location.coordinates;
  const latitude = Number(coordinates?.latitude);
  const longitude = Number(coordinates?.longitude);
  return {
    fullAddress,
    city,
    latitude: Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 ? latitude : undefined,
    longitude: Number.isFinite(longitude) && longitude >= -180 && longitude <= 180 ? longitude : undefined,
    obfuscated,
  };
}

function imagesFor(property) {
  const images = Array.isArray(property?.images) ? property.images : [];
  const result = [];
  for (const image of images) {
    const links = image?.links && typeof image.links === 'object' ? image.links : {};
    const uri = safePhotoUrl(links['350px'] || links['1000px'] || links['200px']);
    if (!uri || result.includes(uri)) continue;
    result.push(uri);
    if (result.length >= 10) break;
  }
  return result;
}

function bestRate(property, adults, nights, requestedCurrency) {
  let best = null;
  const rooms = Array.isArray(property?.rooms) ? property.rooms : [];
  for (const room of rooms) {
    const rates = Array.isArray(room?.rates) ? room.rates : [];
    for (const rate of rates) {
      const pricing = rate?.occupancy_pricing?.[String(adults)];
      const inclusive = pricing?.totals?.inclusive;
      const amount = numericValue(inclusive?.request_currency) || numericValue(inclusive?.billable_currency);
      const bookingUrl = safeExpediaLink(property?.links?.web_details || property?.links?.web_search_results);
      if (!amount || !bookingUrl) continue;
      const choice = {
        amount,
        nightlyAmount: amount.value / nights,
        roomName: String(room?.room_name ?? '').trim(),
        refundable: typeof rate?.refundable === 'boolean' ? rate.refundable : undefined,
        bookingUrl,
      };
      if (!best || choice.amount.value < best.amount.value) best = choice;
    }
  }
  if (best && requestedCurrency && best.amount.currency !== requestedCurrency) return null;
  return best;
}

function contentMap(payload) {
  const result = new Map();
  const items = propertyList(payload);
  for (const property of items) {
    const id = String(property?.property_id ?? '');
    if (id) result.set(id, property);
  }
  return result;
}

function emptyStaySearch(params) {
  return {
    provider: 'expedia',
    checkin: params.checkin,
    checkout: params.checkout,
    nights: params.nights,
    adults: params.adults,
    currency: params.currency,
    offers: [],
  };
}

export async function searchExpediaStays(input, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  customerIp,
} = {}) {
  const validated = validateStaySearch(input, now);
  if (!validated.ok) {
    const error = new Error('Invalid stay search');
    error.code = 'stay_search_invalid';
    error.reason = validated.code;
    throw error;
  }
  const config = {
    apiKey: String(env.EXPEDIA_EAN_API_KEY ?? '').trim(),
    sharedSecret: String(env.EXPEDIA_EAN_SHARED_SECRET ?? '').trim(),
    environment: env.EXPEDIA_EAN_ENVIRONMENT === 'production' ? 'production' : 'test',
  };
  if (!config.apiKey || !config.sharedSecret) {
    const error = new Error('Expedia partner credentials are not configured');
    error.code = 'expedia_not_configured';
    throw error;
  }
  if (typeof fetchImpl !== 'function') {
    const error = new Error('No fetch implementation is available');
    error.code = 'expedia_provider_error';
    throw error;
  }

  const params = validated.value;
  const base = apiBase(config.environment);
  const headers = buildHeaders(config, params.sessionId, customerIp, now.getTime());
  const geographyUrl = new URL(base + '/properties/geography');
  geographyUrl.searchParams.set('include', 'property_ids');
  geographyUrl.searchParams.set('supply_source', 'expedia');
  const geography = await fetchJson(geographyUrl.toString(), {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(makeSearchPolygon(params.latitude, params.longitude, params.radiusKm)),
  }, fetchImpl);
  const propertyIds = propertyIdsFromGeography(geography);
  if (!propertyIds.length) return emptyStaySearch(params);

  const availabilityUrl = new URL(base + '/properties/availability');
  availabilityUrl.searchParams.set('checkin', params.checkin);
  availabilityUrl.searchParams.set('checkout', params.checkout);
  availabilityUrl.searchParams.set('currency', params.currency);
  availabilityUrl.searchParams.set('country_code', params.countryCode);
  availabilityUrl.searchParams.set('language', params.language);
  availabilityUrl.searchParams.append('occupancy', String(params.adults));
  for (const id of propertyIds) availabilityUrl.searchParams.append('property_id', id);

  const contentUrl = new URL(base + '/properties/content');
  contentUrl.searchParams.set('language', params.language);
  for (const field of ['name', 'address', 'ratings', 'location', 'category', 'images']) {
    contentUrl.searchParams.append('include', field);
  }
  for (const id of propertyIds.slice(0, MAX_PROPERTIES_PER_SEARCH)) contentUrl.searchParams.append('property_id', id);

  // Fetch hotel photos/details alongside the date-specific rates so users do not
  // wait for two sequential provider round trips before Stays can render.
  const [availabilityPayload, contentPayload] = await Promise.all([
    fetchJson(availabilityUrl.toString(), { method: 'GET', headers }, fetchImpl),
    fetchJson(contentUrl.toString(), { method: 'GET', headers }, fetchImpl),
  ]);
  const availability = propertyList(availabilityPayload);
  const content = contentMap(contentPayload);
  const offers = [];
  for (const property of availability) {
    const propertyId = String(property?.property_id ?? '');
    const details = content.get(propertyId);
    if (!details || typeof details.name !== 'string' || !details.name.trim()) continue;
    const rate = bestRate(property, params.adults, params.nights, params.currency);
    if (!rate) continue;
    const address = addressDetails(details);
    const guestRating = Number.parseFloat(String(details.ratings?.guest?.overall ?? ''));
    const ratingCount = Number(details.ratings?.guest?.count ?? 0);
    const starRating = Number.parseFloat(String(details.ratings?.property?.rating ?? ''));
    const distance = address.latitude !== undefined && address.longitude !== undefined
      ? distanceKm(params.latitude, params.longitude, address.latitude, address.longitude)
      : undefined;
    offers.push({
      propertyId,
      name: details.name.trim(),
      propertyType: String(details.category?.name ?? details.category?.description ?? 'Stay'),
      fullAddress: address.fullAddress,
      city: address.city,
      latitude: address.latitude,
      longitude: address.longitude,
      obfuscatedLocation: address.obfuscated,
      guestRating: Number.isFinite(guestRating) && guestRating >= 1 && guestRating <= 5 ? guestRating : undefined,
      ratingCount: Number.isFinite(ratingCount) && ratingCount > 0 ? Math.floor(ratingCount) : 0,
      starRating: Number.isFinite(starRating) && starRating >= 0 && starRating <= 5 ? starRating : undefined,
      distanceKm: distance,
      images: imagesFor(details),
      roomName: rate.roomName,
      totalAmount: rate.amount.value.toFixed(2),
      nightlyAmount: rate.nightlyAmount.toFixed(2),
      currency: rate.amount.currency,
      nights: params.nights,
      checkin: params.checkin,
      checkout: params.checkout,
      adults: params.adults,
      refundable: rate.refundable,
      bookingUrl: rate.bookingUrl,
    });
  }
  offers.sort((a, b) => {
    const distanceDelta = Number(a.distanceKm ?? Infinity) - Number(b.distanceKm ?? Infinity);
    return Number.isFinite(distanceDelta) && distanceDelta !== 0
      ? distanceDelta
      : Number(a.totalAmount) - Number(b.totalAmount);
  });
  return {
    provider: 'expedia',
    checkin: params.checkin,
    checkout: params.checkout,
    nights: params.nights,
    adults: params.adults,
    currency: params.currency,
    offers: offers.slice(0, MAX_OFFERS),
  };
}

export function customerIpFromRequest(req) {
  return forwardedCustomerIp(req);
}

export function staySearchValidation(input, now = new Date()) {
  return validateStaySearch(input, now);
}
