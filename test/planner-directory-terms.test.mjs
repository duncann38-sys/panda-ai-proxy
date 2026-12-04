import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { plannerSearchTerms } from '../api/_planner-directory.js';

const source = await readFile(new URL('../api/_planner-directory.js', import.meta.url), 'utf8');

test('Morning Planner searches both the quick stop and sit-down breakfast in one pool', () => {
  const onTheGo = plannerSearchTerms('morning', 'on-the-go');
  const properBreakfast = plannerSearchTerms('morning', 'proper-brekkie');
  assert.deepEqual(properBreakfast, onTheGo);
  assert.ok(onTheGo.some((item) => item.role === 'coffee'));
  assert.ok(onTheGo.some((item) => item.role === 'breakfast'));
  assert.match(source, /coffee shops cafes and espresso bars/);
  assert.match(source, /sit-down breakfast restaurants/);
  assert.match(source, /planner-pool-v7/);
});

test('Night Planner searches explicitly include late bars, clubs and after-midnight venues', () => {
  assert.match(source, /nightclubs and dance clubs open late/);
  assert.match(source, /late bars open after midnight and nightclubs open until 3am/);
  assert.match(source, /dance clubs discos and late-night bars open after midnight/);
  assert.match(source, /term: 'dinner restaurants', role: 'dinner'/);
  assert.match(source, /term: 'cocktail bars wine bars and hotel bars', role: 'drinks'/);
});
