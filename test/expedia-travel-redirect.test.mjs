import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { expediaAuthorization, makeSearchPolygon, searchExpediaStays, staySearchValidation } from '../api/_expedia-travel-redirect.js';

const fixedNow = new Date('2026-12-01T12:00:00.000Z');
const validInput = {
  checkin: '2026-12-05',
  checkout: '2026-12-07',
  latitude: 51.4700,
  longitude: -0.1250,
  adults: 2,
  radiusKm: 6,
  currency: 'GBP',
  countryCode: 'GB',
  sessionId: 'session-123456',
};

test('Expedia signature follows API key + shared secret + Unix timestamp', () => {
  const signature = createHash('sha512').update('keysecret1764590400').digest('hex');
  assert.equal(expediaAuthorization('key', 'secret', 1764590400), 'EAN APIKey=key,Signature=' + signature + ',timestamp=1764590400');
});

test('search polygon is a closed GeoJSON ring in longitude, latitude order', () => {
  const polygon = makeSearchPolygon(51.5, -0.1, 8);
  const ring = polygon.coordinates[0];
  assert.equal(polygon.type, 'Polygon');
  assert.equal(ring.length, 17);
  assert.deepEqual(ring[0], ring[ring.length - 1]);
  assert.ok(ring.every(point => point.length === 2 && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90));
});

test('stay searches reject invalid dates, location, guests, and radius', () => {
  assert.equal(staySearchValidation(validInput, fixedNow).ok, true);
  assert.equal(staySearchValidation({ ...validInput, checkout: validInput.checkin }, fixedNow).code, 'invalid_stay_length');
  assert.equal(staySearchValidation({ ...validInput, latitude: 91 }, fixedNow).code, 'invalid_location');
  assert.equal(staySearchValidation({ ...validInput, adults: 0 }, fixedNow).code, 'invalid_guest_count');
  assert.equal(staySearchValidation({ ...validInput, radiusKm: 21 }, fixedNow).code, 'invalid_radius');
});

test('missing partner credentials fail explicitly without provider requests', async () => {
  await assert.rejects(
    searchExpediaStays(validInput, { env: {}, now: fixedNow, fetchImpl: async () => { throw new Error('must not fetch'); } }),
    error => error.code === 'expedia_not_configured',
  );
});

test('search returns live property content and the lowest safe Expedia rate', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, options });
    let data;
    if (parsed.pathname.endsWith('/properties/geography')) {
      data = { '101': { property_id: '101' }, '102': { property_id: '102' } };
    } else if (parsed.pathname.endsWith('/properties/availability')) {
      assert.equal(parsed.searchParams.get('checkin'), '2026-12-05');
      assert.equal(parsed.searchParams.get('checkout'), '2026-12-07');
      assert.equal(parsed.searchParams.get('currency'), 'GBP');
      assert.equal(parsed.searchParams.get('occupancy'), '2');
      assert.deepEqual(parsed.searchParams.getAll('property_id'), ['101', '102']);
      data = [{
        property_id: '101',
        links: { web_details: { href: 'trackingURL=https%3A%2F%2Fwww.expedia.co.uk%2FHotel.h101.Hotel-Information%3Fchkin%3D2026-12-05' } },
        rooms: [{ room_name: 'King Room', rates: [
          { refundable: false, occupancy_pricing: { '2': { totals: { inclusive: { request_currency: { value: '300.00', currency: 'GBP' } } } } } },
          { refundable: true, occupancy_pricing: { '2': { totals: { inclusive: { request_currency: { value: '240.00', currency: 'GBP' } } } } } },
        ] }],
      }];
    } else {
      assert.ok(parsed.pathname.endsWith('/properties/content'));
      assert.deepEqual(parsed.searchParams.getAll('property_id'), ['101', '102']);
      data = { '101': {
        property_id: '101',
        name: 'Panda House Hotel',
        category: { name: 'Hotel' },
        address: { line_1: '1 High Street', city: 'London', postal_code: 'SW8', country_code: 'GB', obfuscation_required: false },
        ratings: { guest: { overall: '4.8', count: 240 }, property: { rating: '4', type: 'Star' } },
        location: { coordinates: { latitude: 51.47, longitude: -0.125 }, obfuscation_required: false },
        images: Array.from({ length: 12 }, (_, index) => ({ links: { '350px': { href: 'https://images.trvl-media.com/hotel-' + index + '.jpg' } } })),
      } };
    }
    return { ok: true, status: 200, json: async () => data };
  };
  const result = await searchExpediaStays(validInput, {
    env: { EXPEDIA_EAN_API_KEY: 'key', EXPEDIA_EAN_SHARED_SECRET: 'secret', EXPEDIA_EAN_ENVIRONMENT: 'test' },
    fetchImpl,
    now: fixedNow,
  });
  assert.equal(result.provider, 'expedia');
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].name, 'Panda House Hotel');
  assert.equal(result.offers[0].totalAmount, '240.00');
  assert.equal(result.offers[0].nightlyAmount, '120.00');
  assert.equal(result.offers[0].guestRating, 4.8);
  assert.equal(result.offers[0].ratingCount, 240);
  assert.equal(result.offers[0].images.length, 10);
  assert.equal(result.offers[0].images[0], 'https://images.trvl-media.com/hotel-0.jpg');
  assert.equal(result.offers[0].images[9], 'https://images.trvl-media.com/hotel-9.jpg');
  assert.equal(result.offers[0].bookingUrl, 'https://www.expedia.co.uk/Hotel.h101.Hotel-Information?chkin=2026-12-05');
  assert.equal(result.offers[0].refundable, true);
  assert.equal(calls.length, 3);
  assert.match(calls[0].options.headers.Authorization, /^EAN APIKey=key,Signature=[a-f0-9]{128},timestamp=/);
  assert.equal(calls[0].options.headers.Test, 'standard');
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('empty inventory results do not echo the precise search location or session ID', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({}) });
  const result = await searchExpediaStays(validInput, {
    env: { EXPEDIA_EAN_API_KEY: 'key', EXPEDIA_EAN_SHARED_SECRET: 'secret' },
    fetchImpl,
    now: fixedNow,
  });
  assert.deepEqual(result, {
    provider: 'expedia', checkin: '2026-12-05', checkout: '2026-12-07',
    nights: 2, adults: 2, currency: 'GBP', offers: [],
  });
});

test('obfuscated property addresses and image hosts are not exposed', async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/properties/geography')) return { ok: true, json: async () => ({ '201': { property_id: '201' } }) };
    if (parsed.pathname.endsWith('/properties/availability')) return { ok: true, json: async () => [{ property_id: '201', links: { web_details: { href: 'trackingURL=https%3A%2F%2Fwww.expedia.com%2FHotel.h201' } }, rooms: [{ rates: [{ occupancy_pricing: { '2': { totals: { inclusive: { request_currency: { value: '199.00', currency: 'GBP' } } } } } }] }] }] };
    return { ok: true, json: async () => ({ '201': {
      property_id: '201', name: 'Quiet Stay', category: { name: 'Hotel' },
      address: { line_1: 'Secret Road', city: 'London', postal_code: 'SW1', country_code: 'GB', obfuscation_required: true },
      ratings: {}, location: { coordinates: { latitude: 51.5, longitude: -0.1 }, obfuscated_coordinates: { latitude: 51.501, longitude: -0.101 }, obfuscation_required: true },
      images: [{ links: { '350px': { href: 'https://attacker.invalid/image.jpg' } } }],
    } }) };
  };
  const result = await searchExpediaStays(validInput, {
    env: { EXPEDIA_EAN_API_KEY: 'key', EXPEDIA_EAN_SHARED_SECRET: 'secret' },
    fetchImpl,
    now: fixedNow,
  });
  assert.equal(result.offers[0].fullAddress, 'London, GB');
  assert.equal(result.offers[0].latitude, 51.501);
  assert.deepEqual(result.offers[0].images, []);
});

test('search returns all matching hotel offers up to the 100-property cap', async () => {
  const ids = Array.from({ length: 25 }, (_, index) => String(300 + index));
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/properties/geography')) {
      return { ok: true, json: async () => Object.fromEntries(ids.map(property_id => [property_id, { property_id }])) };
    }
    if (parsed.pathname.endsWith('/properties/availability')) {
      return { ok: true, json: async () => ids.map(property_id => ({
        property_id,
        links: { web_details: { href: 'https://www.expedia.co.uk/Hotel.h' + property_id } },
        rooms: [{ rates: [{ occupancy_pricing: { '2': { totals: { inclusive: { request_currency: { value: '150.00', currency: 'GBP' } } } } } }] }],
      })) };
    }
    return { ok: true, json: async () => Object.fromEntries(ids.map(property_id => [property_id, {
      property_id, name: 'Hotel ' + property_id, category: { name: 'Hotel' },
      address: { city: 'London', country_code: 'GB' },
      location: { coordinates: { latitude: 51.47, longitude: -0.12 } }, images: [],
    }])) };
  };
  const result = await searchExpediaStays(validInput, {
    env: { EXPEDIA_EAN_API_KEY: 'key', EXPEDIA_EAN_SHARED_SECRET: 'secret' },
    fetchImpl, now: fixedNow,
  });
  assert.equal(result.offers.length, 25);
  assert.equal(result.offers[0].propertyType, 'Hotel');
});
