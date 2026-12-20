import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPlannerLocationHandler,
  normalizePlannerLocationDetails,
  normalizePlannerGeocodedLocation,
  normalizePlannerLocationSuggestions,
} from '../api/_planner-location.js';

function responseRecorder() {
  return {
    headers: {},
    statusCode: 0,
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

test('location autocomplete keeps Google place predictions and text labels', () => {
  const results = normalizePlannerLocationSuggestions({
    suggestions: [
      { placePrediction: { placeId: 'ChIJpowerstation', text: { text: 'Battersea Power Station, London' }, structuredFormat: { mainText: { text: 'Battersea Power Station' }, secondaryText: { text: 'London' } } } },
      { placePrediction: { placeId: 'bad place id', text: { text: 'Invalid' } } },
    ],
  });
  assert.deepEqual(results, [{
    placeId: 'ChIJpowerstation',
    description: 'Battersea Power Station, London',
    primaryText: 'Battersea Power Station',
    secondaryText: 'London',
  }]);
});

test('Google geocoding resolves typed areas to a place id and exact coordinates', () => {
  assert.deepEqual(normalizePlannerGeocodedLocation({
    status: 'OK',
    results: [{
      place_id: 'ChIJmayfairplace',
      formatted_address: 'Mayfair, London, UK',
      geometry: { location: { lat: 51.5102, lng: -0.1477 } },
    }],
  }, 'Mayfair'), {
    placeId: 'ChIJmayfairplace',
    name: 'Mayfair',
    address: 'Mayfair, London, UK',
    latitude: 51.5102,
    longitude: -0.1477,
  });
  assert.equal(normalizePlannerGeocodedLocation({ results: [] }, 'Soho'), null);
});

test('place details return the selected country code when Google provides it', () => {
  const result = normalizePlannerLocationDetails({
    id: 'ChIJpowerstation', displayName: { text: 'New York' }, formattedAddress: 'New York, NY, USA',
    location: { latitude: 40.71, longitude: -74.0 },
    addressComponents: [{ shortText: 'US', types: ['country'] }],
  });
  assert.equal(result?.countryCode, 'US');
});

test('place details require a valid id, address and exact coordinates', () => {
  assert.deepEqual(normalizePlannerLocationDetails({
    id: 'ChIJpowerstation',
    displayName: { text: 'Battersea Power Station' },
    formattedAddress: 'Battersea Power Station, London SW11',
    location: { latitude: 51.4816, longitude: -0.1445 },
  }), {
    placeId: 'ChIJpowerstation',
    name: 'Battersea Power Station',
    address: 'Battersea Power Station, London SW11',
    latitude: 51.4816,
    longitude: -0.1445,
  });
  assert.equal(normalizePlannerLocationDetails({ id: 'ChIJbad', location: { latitude: 91, longitude: 0 } }), null);
});

test('autocomplete adds a GB restriction, London bias, and Google session token', async () => {
  let request;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false,
    apiKey: () => 'test-api-key',
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return {
        ok: true,
        json: async () => ({ suggestions: [{ placePrediction: { placeId: 'ChIJpowerstation', text: { text: 'Battersea Power Station' } } }] }),
      };
    },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'Mayfair', latitude: '51.48', longitude: '-0.14', sessionToken: 'planner-session-123' } }, res);
  const body = JSON.parse(request.options.body);
  assert.equal(request.url, 'https://places.googleapis.com/v1/places:autocomplete');
  assert.equal(body.input, 'Mayfair, London, UK');
  assert.equal(body.includedRegionCodes[0], 'GB');
  assert.equal(body.regionCode, 'GB');
  assert.equal(body.sessionToken, 'planner-session-123');
  assert.deepEqual(body.locationBias.circle.center, { latitude: 51.5074, longitude: -0.1278 });
  assert.equal(body.locationBias.circle.radius, 50_000);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(res.body.suggestions[0].placeId, 'ChIJpowerstation');
});

test('global autocomplete does not force GB or London bias', async () => {
  let request;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false, apiKey: () => 'test-api-key',
    fetchImpl: async (url, options) => {
      request = { url: String(url), body: JSON.parse(options.body) };
      return { ok: true, json: async () => ({ suggestions: [] }) };
    },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'New York', global: '1' } }, res);
  assert.equal(request.body.input, 'New York');
  assert.equal(request.body.languageCode, 'en');
  assert.equal(Object.hasOwn(request.body, 'includedRegionCodes'), false);
  assert.equal(Object.hasOwn(request.body, 'regionCode'), false);
  assert.equal(Object.hasOwn(request.body, 'locationBias'), false);
  assert.equal(res.statusCode, 200);
});

test('typed Planner area geocoding uses London-qualified GB search and returns coordinates', async () => {
  let requestedUrl;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false,
    apiKey: () => 'test-api-key',
    fetchImpl: async (url) => {
      requestedUrl = new URL(String(url));
      return {
        ok: true,
        json: async () => ({
          status: 'OK',
          results: [{
            place_id: 'ChIJmayfairplace',
            formatted_address: 'Mayfair, London, UK',
            geometry: { location: { lat: 51.5102, lng: -0.1477 } },
          }],
        }),
      };
    },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'Mayfair', geocode: '1' } }, res);
  assert.equal(requestedUrl.origin + requestedUrl.pathname, 'https://maps.googleapis.com/maps/api/geocode/json');
  assert.equal(requestedUrl.searchParams.get('address'), 'Mayfair, London, UK');
  assert.equal(requestedUrl.searchParams.get('region'), 'gb');
  assert.equal(requestedUrl.searchParams.get('components'), 'country:GB');
  assert.equal(requestedUrl.searchParams.get('key'), 'test-api-key');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.location.latitude, 51.5102);
  assert.equal(res.body.location.longitude, -0.1477);
});

test('global geocoding resolves a US city without GB restrictions', async () => {
  let requestedUrl;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false, apiKey: () => 'test-api-key',
    fetchImpl: async url => {
      requestedUrl = new URL(String(url));
      return { ok: true, json: async () => ({ status: 'OK', results: [{
        place_id: 'ChIJnycplace', formatted_address: 'New York, NY, USA',
        address_components: [{ short_name: 'US', types: ['country'] }],
        geometry: { location: { lat: 40.71, lng: -74.0 } },
      }] }) };
    },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'New York', geocode: '1', global: '1' } }, res);
  assert.equal(requestedUrl.searchParams.get('address'), 'New York');
  assert.equal(requestedUrl.searchParams.has('region'), false);
  assert.equal(requestedUrl.searchParams.has('components'), false);
  assert.equal(res.body.location.countryCode, 'US');
  assert.equal(res.body.location.latitude, 40.71);
});

test('place details return a selected result with coordinates', async () => {
  let requestedUrl;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false,
    apiKey: () => 'test-api-key',
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          id: 'ChIJpowerstation',
          displayName: { text: 'Battersea Power Station' },
          formattedAddress: 'London SW11',
          location: { latitude: 51.4816, longitude: -0.1445 },
        }),
      };
    },
  });
  const res = responseRecorder();
  await handler({ query: { placeId: 'ChIJpowerstation', sessionToken: 'planner-session-123' } }, res);
  assert.match(requestedUrl, /\/places\/ChIJpowerstation/);
  assert.equal(new URL(requestedUrl).searchParams.get('sessionToken'), 'planner-session-123');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.location, {
    placeId: 'ChIJpowerstation',
    name: 'Battersea Power Station',
    address: 'London SW11',
    latitude: 51.4816,
    longitude: -0.1445,
  });
});

test('invalid location requests are rejected before Google is called', async () => {
  let requests = 0;
  const handler = createPlannerLocationHandler({
    applyGuard: () => false,
    apiKey: () => 'test-api-key',
    fetchImpl: async () => { requests += 1; throw new Error('unexpected'); },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'x' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(requests, 0);
});

test('request guard can stop location lookup', async () => {
  let requests = 0;
  const handler = createPlannerLocationHandler({
    applyGuard: () => true,
    apiKey: () => 'test-api-key',
    fetchImpl: async () => { requests += 1; },
  });
  const res = responseRecorder();
  await handler({ query: { input: 'Battersea' } }, res);
  assert.equal(requests, 0);
});
