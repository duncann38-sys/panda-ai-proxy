import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { placesMemoryEntry } from '../api/_cost-controls.js';

test('live Panda AI batch results keep fresh photo names and attribution out of stored caches', async () => {
  const source = await readFile(new URL('../api/panda-ai.js', import.meta.url), 'utf8');
  const match = source.match(/function compactBatchVenue\(venue\)\{[\s\S]*?\n\}/);
  assert.ok(match, 'compactBatchVenue projection should exist');
  const compactBatchVenue = new Function(`return (${match[0]})`)();
  const photoNames = [
    { name: 'places/example/photos/current', attribution: 'Photo author' },
  ];
  const venue = compactBatchVenue({
    id: 'ChIJexample',
    photoName: photoNames[0].name,
    photoAttribution: photoNames[0].attribution,
    photoNames,
    photoAttributions: ['Photo author'],
  });

  assert.deepEqual(venue.photoNames, photoNames);
  assert.deepEqual(venue.photoAttributions, ['Photo author']);

  const saved = placesMemoryEntry({ venues: [venue] }, 1_000);
  assert.equal(saved.venues[0].id, 'ChIJexample');
  assert.equal(saved.venues[0].photoName, undefined);
  assert.equal(saved.venues[0].photoNames, undefined);
  assert.equal(saved.venues[0].photoAttribution, undefined);
  assert.equal(saved.venues[0].photoAttributions, undefined);
});
