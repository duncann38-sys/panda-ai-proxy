import assert from 'node:assert/strict';
import test from 'node:test';
import { getPlannerPool } from '../api/_planner-directory.js';

function testRefresh(_key, loader) {
  return loader().then((value) => ({ value, ts: Date.now() }));
}

test('one failed Google role search returns the successful Planner venues', async () => {
  const queries = [];
  const body = await getPlannerPool({
    origin: { latitude: 51.51, longitude: -0.14 },
    area: 'Soho',
    mode: 'night',
    wide: false,
    searchListings: async (query) => {
      queries.push(query);
      if (query.includes('cocktail bars')) throw Object.assign(new Error('provider failed'), { status: 503 });
      return [{
        id: `ChIJvenue${queries.length}`,
        name: 'Planner venue',
        address: 'Soho, London W1D',
        rating: 4.5,
        latitude: 51.51,
        longitude: -0.14,
      }];
    },
    refreshPool: testRefresh,
  });
  assert.equal(body.partialResults, true);
  assert.equal(body.results.length, 3);
  assert.ok(queries.every((query) => query.includes('Soho, London, UK')));
});

test('Planner reports an error only when every Google role search fails', async () => {
  await assert.rejects(getPlannerPool({
    origin: null,
    area: 'Soho test all failed',
    mode: 'night',
    wide: false,
    searchListings: async () => { throw Object.assign(new Error('provider failed'), { status: 503 }); },
    refreshPool: testRefresh,
  }), /provider failed/);
});
