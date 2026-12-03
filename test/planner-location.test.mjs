import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPlannerLocationHandler,
  normalizePlannerLocationDetails,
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

test('autocomplete forwards the location bias and Google session token', async () => {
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
  await handler({ query: { input: 'Battersea Power', latitude: '51.48', longitude: '-0.14', sessionToken: 'planner-session-123' } }, res);
  const body = JSON.parse(request.options.body);
  assert.equal(request.url, 'https://places.googleapis.com/v1/places:autocomplete');
  assert.equal(body.input, 'Battersea Power');
  assert.equal(body.includedRegionCodes[0], 'gb');
  assert.equal(body.sessionToken, 'planner-session-123');
  assert.deepEqual(body.locationBias.circle.center, { latitude: 51.48, longitude: -0.14 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(res.body.suggestions[0].placeId, 'ChIJpowerstation');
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
