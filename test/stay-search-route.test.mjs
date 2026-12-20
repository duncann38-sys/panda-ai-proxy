import assert from 'node:assert/strict';
import test from 'node:test';
import staySearchHandler from '../api/stays/search.js';

function responseRecorder() {
  const headers = new Map();
  return {
    headers,
    statusCode: 200,
    body: null,
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
}

test('Stays API does not invent rates when Expedia partner access is not configured', async () => {
  const oldKey = process.env.EXPEDIA_EAN_API_KEY;
  const oldSecret = process.env.EXPEDIA_EAN_SHARED_SECRET;
  delete process.env.EXPEDIA_EAN_API_KEY;
  delete process.env.EXPEDIA_EAN_SHARED_SECRET;
  try {
    const checkinDate = new Date(Date.now() + 2 * 86400000);
    const checkoutDate = new Date(checkinDate.getTime() + 2 * 86400000);
    const day = date => date.toISOString().slice(0, 10);
    const req = { method: 'POST', headers: {}, body: { checkin: day(checkinDate), checkout: day(checkoutDate), latitude: 51.47, longitude: -0.12, adults: 2, radiusKm: 8 } };
    const res = responseRecorder();
    await staySearchHandler(req, res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { ok: false, error: 'expedia_not_configured' });
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  } finally {
    if (oldKey === undefined) delete process.env.EXPEDIA_EAN_API_KEY; else process.env.EXPEDIA_EAN_API_KEY = oldKey;
    if (oldSecret === undefined) delete process.env.EXPEDIA_EAN_SHARED_SECRET; else process.env.EXPEDIA_EAN_SHARED_SECRET = oldSecret;
  }
});
