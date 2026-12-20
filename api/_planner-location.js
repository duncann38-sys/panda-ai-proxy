import { plannerAreaGeocodeQuery } from './_planner-area.js';

const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{8,256}$/;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const AUTOCOMPLETE_URL = 'https://places.googleapis.com/v1/places:autocomplete';
const PLACE_DETAILS_URL = 'https://places.googleapis.com/v1/places';
const GEOCODING_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const LONDON_LOCATION_BIAS = { latitude: 51.5074, longitude: -0.1278 };
const LONDON_BIAS_RADIUS_METERS = 50_000;

function countryCodeFromComponents(components, legacy = false) {
  if (!Array.isArray(components)) return undefined;
  const country = components.find((component) => Array.isArray(component?.types) && component.types.includes('country'));
  const code = legacy ? country?.short_name : country?.shortText;
  return typeof code === 'string' && /^[A-Za-z]{2}$/.test(code) ? code.toUpperCase() : undefined;
}

function validSessionToken(value) {
  return typeof value === 'string' && SESSION_TOKEN_PATTERN.test(value) ? value : '';
}

export function normalizePlannerLocationSuggestions(payload) {
  const suggestions = Array.isArray(payload?.suggestions) ? payload.suggestions : [];
  return suggestions.flatMap((suggestion) => {
    const prediction = suggestion?.placePrediction;
    const placeId = prediction?.placeId;
    const description = prediction?.text?.text;
    if (typeof placeId !== 'string' || !PLACE_ID_PATTERN.test(placeId)
      || typeof description !== 'string' || !description.trim()) return [];
    return [{
      placeId,
      description: description.trim(),
      primaryText: prediction.structuredFormat?.mainText?.text?.trim() || description.trim(),
      secondaryText: prediction.structuredFormat?.secondaryText?.text?.trim() || '',
    }];
  }).slice(0, 6);
}

export function normalizePlannerLocationDetails(payload) {
  const latitude = Number(payload?.location?.latitude);
  const longitude = Number(payload?.location?.longitude);
  const placeId = payload?.id;
  const name = payload?.displayName?.text;
  const address = payload?.formattedAddress;
  if (typeof placeId !== 'string' || !PLACE_ID_PATTERN.test(placeId)
    || typeof name !== 'string' || !name.trim()
    || typeof address !== 'string' || !address.trim()
    || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  return {
    placeId,
    name: name.trim(),
    address: address.trim(),
    latitude,
    longitude,
    ...(countryCodeFromComponents(payload?.addressComponents) ? { countryCode: countryCodeFromComponents(payload.addressComponents) } : {}),
  };
}

export function normalizePlannerGeocodedLocation(payload, input) {
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const result = results.find((item) => {
    const latitude = Number(item?.geometry?.location?.lat);
    const longitude = Number(item?.geometry?.location?.lng);
    return typeof item?.place_id === 'string' && PLACE_ID_PATTERN.test(item.place_id)
      && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
      && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
      && typeof item?.formatted_address === 'string' && item.formatted_address.trim();
  });
  if (!result) return null;
  return {
    placeId: result.place_id,
    name: String(input || '').trim(),
    address: result.formatted_address.trim(),
    latitude: Number(result.geometry.location.lat),
    longitude: Number(result.geometry.location.lng),
    ...(countryCodeFromComponents(result.address_components, true) ? { countryCode: countryCodeFromComponents(result.address_components, true) } : {}),
  };
}

export function createPlannerLocationHandler({
  applyGuard,
  apiKey,
  fetchImpl = fetch,
  sendError = (res, status, message) => res.status(status).json({ error: message }),
} = {}) {
  return async function plannerLocationHandler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (applyGuard(req, res, { limit: true })) return;
    const query = req?.query && typeof req.query === 'object' ? req.query : {};
    const token = validSessionToken(query.sessionToken);
    const globalSearch = query.global === '1';
    const key = apiKey();
    if (!key) {
      sendError(res, 503, 'Google location search is not configured.');
      return;
    }

    const placeId = typeof query.placeId === 'string' ? query.placeId : '';
    const input = typeof query.input === 'string' ? query.input.trim() : '';
    if (placeId) {
      if (!PLACE_ID_PATTERN.test(placeId)) {
        sendError(res, 400, 'Choose a valid Google location.');
        return;
      }
      const detailsUrl = new URL(`${PLACE_DETAILS_URL}/${encodeURIComponent(placeId)}`);
      detailsUrl.searchParams.set('languageCode', globalSearch ? 'en' : 'en-GB');
      if (token) detailsUrl.searchParams.set('sessionToken', token);
      try {
        const response = await fetchImpl(detailsUrl, {
          headers: {
            'X-Goog-Api-Key': key,
            'X-Goog-FieldMask': 'id,displayName,formattedAddress,location,addressComponents',
          },
          signal: AbortSignal.timeout(8_000),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          sendError(res, response.status === 429 ? 429 : 502, 'Google location details could not be loaded.');
          return;
        }
        const location = normalizePlannerLocationDetails(payload);
        if (!location) {
          sendError(res, 404, 'Google did not return coordinates for that location.');
          return;
        }
        res.status(200).json({ location });
      } catch (error) {
        sendError(res, error?.name === 'TimeoutError' ? 504 : 502, 'Google location details could not be loaded.');
      }
      return;
    }

    if (input.length < 3 || input.length > 100) {
      sendError(res, 400, 'Enter a location between 3 and 100 characters.');
      return;
    }
    if (query.geocode === '1') {
      const geocodeUrl = new URL(GEOCODING_URL);
      geocodeUrl.searchParams.set('address', plannerAreaGeocodeQuery(input));
      if (!globalSearch) {
        geocodeUrl.searchParams.set('region', 'gb');
        geocodeUrl.searchParams.set('components', 'country:GB');
      }
      geocodeUrl.searchParams.set('key', key);
      try {
        const response = await fetchImpl(geocodeUrl, {
          signal: AbortSignal.timeout(8_000),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.status === 'REQUEST_DENIED' || payload?.status === 'OVER_QUERY_LIMIT') {
          sendError(res, payload?.status === 'OVER_QUERY_LIMIT' || response.status === 429 ? 429 : 502,
            'Google could not resolve that Planner area.');
          return;
        }
        const location = normalizePlannerGeocodedLocation(payload, input);
        if (!location) {
          sendError(res, payload?.status === 'ZERO_RESULTS' ? 404 : 502,
            'Google did not return coordinates for that Planner area.');
          return;
        }
        res.status(200).json({ location });
      } catch (error) {
        sendError(res, error?.name === 'TimeoutError' ? 504 : 502,
          'Google could not resolve that Planner area.');
      }
      return;
    }

    const body = {
      input: plannerAreaGeocodeQuery(input),
      languageCode: globalSearch ? 'en' : 'en-GB',
      ...(!globalSearch ? { includedRegionCodes: ['GB'], regionCode: 'GB' } : {}),
      ...(token ? { sessionToken: token } : {}),
    };
    if (!globalSearch) {
      body.locationBias = {
        circle: {
          center: LONDON_LOCATION_BIAS,
          radius: LONDON_BIAS_RADIUS_METERS,
        },
      };
    }
    try {
      const response = await fetchImpl(AUTOCOMPLETE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        sendError(res, response.status === 429 ? 429 : 502, 'Google location search could not be completed.');
        return;
      }
      res.status(200).json({ suggestions: normalizePlannerLocationSuggestions(payload) });
    } catch (error) {
      sendError(res, error?.name === 'TimeoutError' ? 504 : 502, 'Google location search could not be completed.');
    }
  };
}
