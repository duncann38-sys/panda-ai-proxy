import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlacePhotoHandler } from '../api/_place-photo-handler.js';

function makeResponse() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

function request(query = { name: 'places/ChIJexample/photos/reference' }) {
  return {
    method: 'GET',
    headers: { 'x-forwarded-for': '192.0.2.10' },
    socket: {},
    query,
  };
}

function makeHandler(overrides = {}) {
  const logged = [];
  const calls = [];
  const handler = createPlacePhotoHandler({
    guard: () => false,
    fetchImage: async (...args) => {
      calls.push(args);
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    },
    getStore: () => ({ store: true }),
    consumeBudget: async () => ({ allowed: true }),
    getApiKey: () => 'unit-test-only',
    getDailyLimit: () => '100',
    createTimeoutSignal: () => new AbortController().signal,
    logFailure: (event) => logged.push(event),
    ...overrides,
  });
  return { handler, logged, calls };
}

test('expired Google photo references are not reported as server failures', async () => {
  for (const upstreamStatus of [400, 404, 410]) {
    const { handler, logged } = makeHandler({
      fetchImage: async () => new Response('', { status: upstreamStatus }),
    });
    const res = makeResponse();

    await handler(request(), res);

    assert.equal(res.statusCode, 410);
    assert.equal(res.body.code, 'photo_reference_expired');
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(logged[0].upstreamStatus, upstreamStatus);
    assert.equal(JSON.stringify(logged).includes('ChIJexample'), false);
  }
});

test('provider rate limits remain 429 and pass through Retry-After', async () => {
  const { handler } = makeHandler({
    fetchImage: async () => new Response('', {
      status: 429,
      headers: { 'Retry-After': '2' },
    }),
  });
  const res = makeResponse();

  await handler(request(), res);

  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['retry-after'], '2');
  assert.equal(res.body.code, 'rate_limited');
});

test('upstream failures remain gateway errors and photo requests are not retried', async () => {
  const { handler, calls } = makeHandler({
    fetchImage: async (...args) => {
      calls.push(args);
      return new Response('', { status: 503 });
    },
  });
  const res = makeResponse();

  await handler(request(), res);

  assert.equal(res.statusCode, 502);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].retries, 0);
  assert.ok(calls[0][1].signal instanceof AbortSignal);
});

test('max=400 is valid and remains an uncached Google photo request', async () => {
  const { handler, calls } = makeHandler();
  const res = makeResponse();

  await handler(request({
    name: 'places/ChIJexample/photos/reference',
    max: '400',
  }), res);

  assert.equal(res.statusCode, 200);
  assert.match(calls[0][0], /maxWidthPx=400&maxHeightPx=400$/);
  assert.equal(res.headers['cache-control'], 'private, no-store');
});

test('upstream timeouts return 504 instead of timing out the Vercel invocation', async () => {
  const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  const { handler, logged } = makeHandler({
    fetchImage: async () => { throw timeout; },
  });
  const res = makeResponse();

  await handler(request(), res);

  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, 'upstream_timeout');
  assert.equal(logged[0].stage, 'google_photo_fetch');
  assert.equal(JSON.stringify(logged).includes('timeout'), false);
});

test('daily budget storage failures stay fail-closed and are diagnosable', async () => {
  let upstreamCalls = 0;
  const { handler, logged } = makeHandler({
    consumeBudget: async () => ({ allowed: false, reason: 'storage_unavailable' }),
    fetchImage: async () => { upstreamCalls += 1; return new Response('image'); },
  });
  const res = makeResponse();

  await handler(request(), res);

  assert.equal(res.statusCode, 503);
  assert.equal(logged[0].stage, 'daily_budget');
  assert.equal(logged[0].reason, 'storage_unavailable');
  assert.equal(upstreamCalls, 0);
});

test('guard exceptions are contained and logged without photo details', async () => {
  const { handler, logged } = makeHandler({
    guard: () => { throw new TypeError('forwarded header parsing failed'); },
  });
  const res = makeResponse();

  await handler(request(), res);

  assert.equal(res.statusCode, 503);
  assert.equal(logged[0].stage, 'request_guard');
  assert.equal(logged[0].errorName, 'TypeError');
  assert.equal(JSON.stringify(logged).includes('ChIJexample'), false);
  assert.equal(JSON.stringify(logged).includes('forwarded header'), false);
});

test('missing query and missing Maps key return controlled client/service errors', async () => {
  const missingName = makeHandler();
  const invalidRes = makeResponse();
  await missingName.handler(request({}), invalidRes);
  assert.equal(invalidRes.statusCode, 400);

  let budgetCalls = 0;
  const noKey = makeHandler({
    getApiKey: () => '',
    consumeBudget: async () => { budgetCalls += 1; return { allowed: true }; },
  });
  const noKeyRes = makeResponse();
  await noKey.handler(request(), noKeyRes);
  assert.equal(noKeyRes.statusCode, 503);
  assert.equal(budgetCalls, 0);
  assert.equal(noKey.logged[0].reason, 'google_maps_key_missing');
});
