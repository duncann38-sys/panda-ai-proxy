import assert from 'node:assert/strict';
import test from 'node:test';
import { createPartnerVenuesHandler } from '../api/_partner-venues-handler.js';

function makeResponse() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; this.writableEnded = true; return this; },
  };
}

function makeHandler(overrides = {}) {
  const logged = [];
  const handler = createPartnerVenuesHandler({
    applyVenueGuard: () => false,
    readCoordinates: (query) => {
      const latitude = Number(query.latitude);
      const longitude = Number(query.longitude);
      return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
    },
    searchVenueListings: async () => [],
    sendVenueError: (res, error, message) => res.status(error?.status || 502).json({ error: message }),
    getBangingDirectory: async () => ({ results: [], complete: false }),
    getPlannerPool: async () => ({ results: [] }),
    logFailure: (event) => logged.push(event),
    ...overrides,
  });
  return { handler, logged };
}

test('Banging guard exceptions are contained and logged without request details', async () => {
  const { handler, logged } = makeHandler({
    applyVenueGuard: () => { throw new TypeError('forwarded header parsing failed'); },
  });
  const res = makeResponse();

  await handler({ query: { banging: '1', latitude: '51.5', longitude: '-0.1' } }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal(res.headers['retry-after'], '3');
  assert.equal(logged[0].stage, 'request_guard');
  assert.equal(logged[0].errorName, 'TypeError');
  assert.equal(JSON.stringify(logged).includes('forwarded header'), false);
});

test('missing query data returns a controlled client error instead of throwing', async () => {
  const { handler } = makeHandler();
  const res = makeResponse();

  await handler({ headers: {} }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'Enter a venue name or UK area between 2 and 120 characters.');
});

test('venue search results with Google photo references are never cached', async () => {
  const { handler } = makeHandler({
    searchVenueListings: async () => [{
      id: 'ChIJexample',
      photoNames: [{ name: 'places/ChIJexample/photos/current', attribution: 'Photo author' }],
    }],
  });
  const res = makeResponse();

  await handler({ query: { query: 'Cinnamon Kitchen' } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal(res.body.results[0].photoNames[0].name, 'places/ChIJexample/photos/current');
});

test('failed live Banging feed responses are not cached and can retry quickly', async () => {
  const { handler, logged } = makeHandler({
    getBangingDirectory: async () => { throw Object.assign(new Error('upstream detail'), { status: 502 }); },
  });
  const res = makeResponse();

  await handler({ query: { banging: '1', latitude: '51.5', longitude: '-0.1' } }, res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal(res.headers['retry-after'], '3');
  assert.equal(logged[0].stage, 'banging_directory');
  assert.equal(JSON.stringify(logged).includes('upstream detail'), false);
});

test('Planner pool accepts every price tier and forwards mode, area, and widening stage', async () => {
  let received;
  const { handler } = makeHandler({
    getPlannerPool: async (options) => {
      received = options;
      return { results: [{ id: 'ChIplanner' }] };
    },
  });
  const res = makeResponse();

  await handler({
    query: {
      planner_pool: '1',
      mode: 'morning',
      morningOption: 'proper-brekkie',
      stage: 'wide',
      area: 'Battersea',
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(received, {
    origin: null,
    area: 'Battersea',
    mode: 'morning',
    morningOption: 'proper-brekkie',
    wide: true,
  });
  assert.deepEqual(res.body.results, [{ id: 'ChIplanner' }]);
});

test('Planner search errors are logged without exposing the typed area', async () => {
  const { handler, logged } = makeHandler({
    getPlannerPool: async () => { throw Object.assign(new Error('Google request failed'), { status: 503 }); },
  });
  const res = makeResponse();

  await handler({
    query: { planner_pool: '1', mode: 'night', stage: 'near', area: 'Soho' },
  }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(logged[0].stage, 'planner_directory');
  assert.equal(logged[0].errorName, 'Error');
  assert.equal(logged[0].errorStatus, 503);
  assert.equal(JSON.stringify(logged).includes('Soho'), false);
});
