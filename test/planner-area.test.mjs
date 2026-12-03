import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { filterPlannerAreaVenues, plannerAreaGeocodeQuery, strictRequestedArea, venueInsideAreaViewport } from '../api/_planner-area.js';

const viewport = {
  northeast: { lat: 51.53, lng: -0.12 },
  southwest: { lat: 51.49, lng: -0.16 },
};
const apiSource = await readFile(new URL('../api/panda-ai.js', import.meta.url), 'utf8');

test('strictly keeps Chelsea, Battersea and Mayfair venues in their own areas', () => {
  const venues = [
    { id: 'chelsea', address: 'Duke of York Square, London SW3 4LY', lat: 51.49, lng: -0.16 },
    { id: 'battersea', address: 'Nine Elms, London SW11 7BD', lat: 51.47, lng: -0.14 },
    { id: 'mayfair', address: 'Brook Street, London W1K 4HR', lat: 51.51, lng: -0.15 },
  ];
  assert.deepEqual(filterPlannerAreaVenues(venues, 'Chelsea').map(venue => venue.id), ['chelsea']);
  assert.deepEqual(filterPlannerAreaVenues(venues, 'Battersea').map(venue => venue.id), ['battersea']);
  assert.deepEqual(filterPlannerAreaVenues(venues, 'Mayfair').map(venue => venue.id), ['mayfair']);
});

test('geocoded bounds constrain generic typed areas and require valid venue coordinates', () => {
  const venues = [
    { id: 'inside', lat: 51.51, lng: -0.14 },
    { id: 'outside', lat: 51.48, lng: -0.14 },
    { id: 'missing-coordinate', address: 'Mayfair' },
  ];
  assert.deepEqual(filterPlannerAreaVenues(venues, 'Marylebone', viewport).map(venue => venue.id), ['inside']);
  assert.equal(venueInsideAreaViewport(venues[0], viewport), true);
  assert.equal(venueInsideAreaViewport(venues[2], viewport), false);
});

test('unknown areas require their name when geocoding has no boundary', () => {
  const venues = [
    { id: 'matching', fullAddress: 'Sutton-in-Ashfield, Nottinghamshire' },
    { id: 'other', fullAddress: 'Chelsea, London SW3' },
  ];
  assert.deepEqual(filterPlannerAreaVenues(venues, 'Sutton in Ashfield').map(venue => venue.id), ['matching']);
  assert.equal(strictRequestedArea('Mayfair, London'), 'mayfair');
});

test('known London areas are geocoded with a London qualifier', () => {
  assert.equal(plannerAreaGeocodeQuery('Mayfair'), 'Mayfair, London, UK');
  assert.equal(plannerAreaGeocodeQuery('Chelsea'), 'Chelsea, London, UK');
  assert.equal(plannerAreaGeocodeQuery('Soho'), 'Soho, London, UK');
  assert.equal(plannerAreaGeocodeQuery('Sutton in Ashfield'), 'Sutton in Ashfield');
  assert.equal(plannerAreaGeocodeQuery('Battersea Park'), 'Battersea Park');
  assert.equal(plannerAreaGeocodeQuery('Battersea Power Station'), 'Battersea Power Station');
  assert.match(apiSource, /geocodeArea\(plannerAreaGeocodeQuery\(plannerArea\)\)/);
});

test('Planner search returns meal service flags and local opening periods', () => {
  for (const field of [
    'places.servesBreakfast',
    'places.servesBrunch',
    'places.servesLunch',
    'places.servesDinner',
    'places.servesCocktails',
    'places.utcOffsetMinutes',
    'places.currentOpeningHours.periods',
    'places.regularOpeningHours.periods',
  ]) assert.ok(apiSource.includes(field), `Planner Places field ${field} is requested`);
  assert.match(apiSource, /currentOpeningPeriods:p\.currentOpeningHours\?\.periods/);
  assert.match(apiSource, /regularOpeningPeriods:p\.regularOpeningHours\?\.periods/);
});
