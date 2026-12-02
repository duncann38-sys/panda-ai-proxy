import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const venuePhotoSource = await readFile(new URL('../api/_venue-photos.js', import.meta.url), 'utf8');
const serviceSource = venuePhotoSource.slice(
  venuePhotoSource.indexOf('export function createVenuePhotoService'),
  venuePhotoSource.indexOf('const photoService ='),
).replace(/^export /, '');

function makeService({ fetch, consumeBudget = async () => ({ allowed: true }), recordCost = () => {} }) {
  const requestError = (message, status) => Object.assign(new Error(message), { status });
  const createVenuePhotoService = new Function(
    'GOOGLE_DETAILS_URL',
    'GOOGLE_PHOTO_FIELD_MASK',
    'MAX_VENUE_PHOTOS',
    'DEFAULT_PHOTO_DIMENSION',
    'MAX_PHOTO_DIMENSION',
    'requestError',
    'process',
    'Buffer',
    `${serviceSource}\nreturn createVenuePhotoService;`,
  )(
    'https://places.googleapis.com/v1/places',
    'photos.name,photos.authorAttributions',
    10,
    900,
    1600,
    requestError,
    process,
    Buffer,
  );
  return createVenuePhotoService({
    getStore: () => ({ testStore: true }),
    consumeBudget,
    recordCost,
    fetch,
    getApiKey: () => 'unit-test-only',
  });
}

const photoMetadata = (name, extra = {}) => new Response(JSON.stringify({
  photos: [{
    name,
    authorAttributions: [{
      displayName: 'Photo author',
      uri: 'https://example.test/author',
      ...extra,
    }],
  }],
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

const photoImage = () => new Response(new Uint8Array([255, 216, 255, 217]), {
  status: 200,
  headers: { 'Content-Type': 'image/jpeg' },
});

test('expired photo names refresh current metadata once and retry with the new name', async () => {
  const urls = [];
  let metadataCalls = 0;
  const service = makeService({
    fetch: async url => {
      urls.push(String(url));
      if (!String(url).includes('/media?')) {
        metadataCalls++;
        return photoMetadata(
          metadataCalls === 1 ? 'places/example/photos/expired' : 'places/example/photos/current',
        );
      }
      return urls.filter(value => value.includes('/media?')).length === 1
        ? new Response('', { status: 404 })
        : photoImage();
    },
  });

  const image = await service.getVenuePhotoImage('ChIJexample', 0);
  assert.equal(image.contentType, 'image/jpeg');
  assert.equal(image.body.length, 4);
  assert.equal(metadataCalls, 2);
  assert.match(urls[0], /places\/ChIJexample$/);
  assert.match(urls[1], /photos\/expired\/media/);
  assert.match(urls[2], /places\/ChIJexample$/);
  assert.match(urls[3], /photos\/current\/media/);
});

test('provider errors do not trigger extra metadata or image calls', async () => {
  let calls = 0;
  const service = makeService({
    fetch: async url => {
      calls++;
      return String(url).includes('/media?')
        ? new Response('', { status: 503 })
        : photoMetadata('places/example/photos/current');
    },
  });

  await assert.rejects(service.getVenuePhotoImage('ChIJexample', 0), { status: 502 });
  assert.equal(calls, 2);
});

test('Places metadata errors fail without requesting an image', async () => {
  let calls = 0;
  const service = makeService({
    fetch: async () => {
      calls++;
      return new Response('', { status: 503 });
    },
  });

  await assert.rejects(service.getVenuePhotoImage('ChIJexample', 0), { status: 502 });
  assert.equal(calls, 1);
});

test('daily budget exhaustion during stale-reference recovery fails closed', async () => {
  const callsByKind = { places: 0, photos: 0 };
  let providerCalls = 0;
  const service = makeService({
    consumeBudget: async (_store, kind) => {
      callsByKind[kind]++;
      return callsByKind[kind] <= 1
        ? { allowed: true }
        : { allowed: false, reason: 'limit' };
    },
    fetch: async url => {
      providerCalls++;
      return String(url).includes('/media?')
        ? new Response('', { status: 404 })
        : photoMetadata('places/example/photos/expired');
    },
  });

  await assert.rejects(service.getVenuePhotoImage('ChIJexample', 0), { status: 429 });
  assert.deepEqual(callsByKind, { places: 2, photos: 1 });
  assert.equal(providerCalls, 2);
});

test('current metadata preserves Google photo attribution for the response', async () => {
  const service = makeService({ fetch: async () => photoMetadata('places/example/photos/current') });
  const photos = await service.getVenuePhotos('ChIJexample');
  assert.deepEqual(photos[0].attribution, [{
    displayName: 'Photo author',
    uri: 'https://example.test/author',
  }]);

  const endpoint = await readFile(
    new URL('../api/partner/venues/[placeId]/photos.js', import.meta.url),
    'utf8',
  );
  assert.match(endpoint, /attribution:\s*photo\.attribution/);
});

test('full-detail image requests can request a crisp bounded size', async () => {
  const urls = [];
  const service = makeService({
    fetch: async url => {
      urls.push(String(url));
      return String(url).includes('/media?')
        ? photoImage()
        : photoMetadata('places/example/photos/current');
    },
  });

  await service.getVenuePhotoImage('ChIJexample', 0, 1600);
  assert.match(urls[1], /maxHeightPx=1600&maxWidthPx=1600/);
});

test('photo references are not stored in metadata or shared venue-search caches', async () => {
  const searchSource = await readFile(new URL('../api/_venue-live.js', import.meta.url), 'utf8');
  assert.doesNotMatch(venuePhotoSource, /photoCache|inFlightPhotos|venue_photo_cache_v1/);
  assert.match(searchSource, /!hasPhotoReferences\(shared\.value\)/);
  assert.match(searchSource, /!hasPhotoReferences\(results\)/);
});
