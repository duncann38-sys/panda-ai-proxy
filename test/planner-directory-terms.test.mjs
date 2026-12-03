import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../api/_planner-directory.js', import.meta.url), 'utf8');

test('Planner search targets sit-down breakfast and quick morning choices separately', () => {
  assert.match(source, /specialty espresso bars and coffee kiosks/);
  assert.match(source, /bagel croissant and breakfast sandwich counters/);
  assert.match(source, /sit-down breakfast restaurants/);
  assert.match(source, /all-day breakfast cafes and diners/);
  assert.match(source, /'proper-brekkie': \[[\s\S]*?role: 'breakfast'/);
});

test('Night Planner searches explicitly include late bars, clubs and after-midnight venues', () => {
  assert.match(source, /nightclubs and dance clubs open late/);
  assert.match(source, /late bars open after midnight and nightclubs open until 3am/);
  assert.match(source, /dance clubs discos and late-night bars open after midnight/);
  assert.match(source, /term: 'dinner restaurants', role: 'dinner'/);
  assert.match(source, /term: 'cocktail bars wine bars and hotel bars', role: 'drinks'/);
});
