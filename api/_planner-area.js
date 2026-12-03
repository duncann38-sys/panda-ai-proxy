export const STRICT_LOCATION_RULES = {
  chelsea: ['chelsea', 'sw3', 'sw10'],
  battersea: ['battersea', 'sw11', 'sw8'],
  mayfair: ['mayfair', 'w1j', 'w1k', 'w1s'],
  soho: ['soho', 'w1d', 'w1f'],
  shoreditch: ['shoreditch', 'e1', 'ec2a'],
  kensington: ['kensington', 'w8', 'sw5', 'sw7'],
  camden: ['camden', 'nw1'],
  brixton: ['brixton', 'sw2', 'sw9'],
};

const LONDON_PLANNER_AREA_NAMES = {
  chelsea: 'Chelsea',
  battersea: 'Battersea',
  mayfair: 'Mayfair',
  soho: 'Soho',
  shoreditch: 'Shoreditch',
  kensington: 'Kensington',
  camden: 'Camden',
  brixton: 'Brixton',
};

const normalizeAreaText = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const matchesTerm = (text, term) => {
  const escaped = String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text);
};

export function strictRequestedArea(value) {
  const normalized = normalizeAreaText(value);
  return Object.keys(STRICT_LOCATION_RULES).find(area => matchesTerm(normalized, area)) || '';
}

/** Disambiguate known London neighbourhoods before Planner geocoding. */
export function plannerAreaGeocodeQuery(value) {
  const original = String(value || '').trim();
  const normalized = normalizeAreaText(original);
  const target = strictRequestedArea(original);
  const londonName = target ? LONDON_PLANNER_AREA_NAMES[target] : null;
  const isAreaOnly = target && [target, `${target} london`, `${target} london uk`, `${target} uk`]
    .includes(normalized);
  return londonName && isAreaOnly ? `${londonName}, London, UK` : original;
}

export function venueMatchesStrictArea(venue, target) {
  const terms = STRICT_LOCATION_RULES[target];
  if (!terms) return false;
  const text = normalizeAreaText([venue?.name, venue?.address, venue?.fullAddress, venue?.area].filter(Boolean).join(' '));
  return terms.some(term => matchesTerm(text, term));
}

export function venueInsideAreaViewport(venue, viewport) {
  const north = Number(viewport?.northeast?.lat);
  const east = Number(viewport?.northeast?.lng);
  const south = Number(viewport?.southwest?.lat);
  const west = Number(viewport?.southwest?.lng);
  const lat = Number(venue?.lat);
  const lng = Number(venue?.lng);
  if (![north, east, south, west, lat, lng].every(Number.isFinite)) return false;
  return lat >= south && lat <= north && lng >= west && lng <= east;
}

export function filterPlannerAreaVenues(venues, area, viewport) {
  const normalizedArea = normalizeAreaText(area);
  if (!normalizedArea) return Array.isArray(venues) ? venues : [];
  const target = strictRequestedArea(normalizedArea);
  const hasViewport = Boolean(viewport?.northeast && viewport?.southwest);
  return (Array.isArray(venues) ? venues : []).filter(venue => {
    if (hasViewport && !venueInsideAreaViewport(venue, viewport)) return false;
    if (target) return venueMatchesStrictArea(venue, target);
    if (hasViewport) return true;
    const text = normalizeAreaText([venue?.name, venue?.address, venue?.fullAddress, venue?.area].filter(Boolean).join(' '));
    return text.includes(normalizedArea);
  });
}
