import { plannerAreaGeocodeQuery } from './_planner-area.js';

async function defaultSearchListings(...args) {
  const { searchVenueListings } = await import('./_venue-live.js');
  return searchVenueListings(...args);
}

async function defaultRefreshPool(...args) {
  const { refresh } = await import('./_banging-directory.js');
  return refresh(...args);
}

const TTL = 3 * 60 * 60 * 1000;
const roles = {
  morning: [
    { term: 'coffee shops cafes and espresso bars', role: 'coffee' },
    { term: 'bakeries serving coffee and grab-and-go breakfast', role: 'coffee' },
    { term: 'sit-down breakfast restaurants and all-day breakfast cafes', role: 'breakfast' },
    { term: 'brunch restaurants and hotel breakfast restaurants', role: 'breakfast' },
  ],
  lunch: [
    { term: 'restaurants serving lunch', role: 'lunch' },
    { term: 'pubs bars and wine bars for drinks after lunch', role: 'drinks' },
    { term: 'cafes and brasseries serving lunch', role: 'lunch' },
  ],
  night: [
    { term: 'dinner restaurants', role: 'dinner' },
    { term: 'cocktail bars wine bars and hotel bars', role: 'drinks' },
    { term: 'nightclubs and dance clubs open late', role: 'nightlife' },
    { term: 'late bars open after midnight and nightclubs open until 3am', role: 'nightlife' },
  ],
};

const wideRoles = {
  morning: [
    { term: 'independent coffee shops and bakery cafes', role: 'coffee' },
    { term: 'espresso bars and coffee counters serving breakfast', role: 'coffee' },
    { term: 'independent sit-down breakfast and brunch cafes', role: 'breakfast' },
    { term: 'full English breakfast and hotel brunch restaurants', role: 'breakfast' },
  ],
  lunch: [
    { term: 'independent restaurants serving lunch', role: 'lunch' },
    { term: 'local pubs wine bars and cocktail bars', role: 'drinks' },
    { term: 'bistros and cafes serving lunch', role: 'lunch' },
  ],
  night: [
    { term: 'restaurants open for dinner', role: 'dinner' },
    { term: 'swanky cocktail bars and exclusive hotel bars', role: 'drinks' },
    { term: 'nightclubs late bars and members clubs open late', role: 'nightlife' },
    { term: 'dance clubs discos and late-night bars open after midnight', role: 'nightlife' },
  ],
};

export function plannerSearchTerms(mode, morningOption, wide = false) {
  if (mode === 'morning') {
    return [...roles.morning, ...(wide ? wideRoles.morning : [])];
  }
  return [...roles[mode], ...(wide ? wideRoles[mode] : [])];
}

export async function getPlannerPool({
  origin,
  area,
  mode,
  morningOption,
  wide,
  searchListings = defaultSearchListings,
  refreshPool = defaultRefreshPool,
}) {
  const centre = origin ? {
    latitude: Math.round(origin.latitude * 100) / 100,
    longitude: Math.round(origin.longitude * 100) / 100,
  } : null;
  const requestedArea = typeof area === 'string' ? area.trim() : '';
  const searchArea = requestedArea ? plannerAreaGeocodeQuery(requestedArea) : '';
  const option = mode === 'morning' ? 'both' : 'all';
  const baseTerms = plannerSearchTerms(mode, morningOption, false);
  const extraTerms = wide ? plannerSearchTerms(mode, morningOption, true).slice(baseTerms.length) : [];
  const terms = [...baseTerms, ...extraTerms];
  const key = `planner-pool-v7:${mode}:${option}:${searchArea.toLowerCase()}:${centre?.latitude}:${centre?.longitude}:${wide ? 'wide' : 'near'}`;
  const stored = await refreshPool(key, async () => {
    const found = new Map();
    let successfulSearches = 0;
    let failedSearches = 0;
    const collect = async ({ term, role }, bias, namedArea = searchArea) => {
      const query = namedArea ? `${term} in ${namedArea}` : term;
      const results = await searchListings(query, bias, {
        ttlMs: TTL,
        rankByDistance: Boolean(bias),
        includePhotos: false,
      });
      successfulSearches += 1;
      for (const result of results) {
        const previous = found.get(result.id);
        found.set(result.id, {
          ...previous,
          ...result,
          plannerRoles: [...new Set([...(previous?.plannerRoles || []), role])],
        });
      }
    };
    const initialSearches = await Promise.allSettled(terms.map(item => collect(item, centre)));
    failedSearches += initialSearches.filter((result) => result.status === 'rejected').length;
    if (wide) {
      if (!searchArea && centre) {
        // Widen current-location searches only after the nearby pool is exhausted.
        const deltaLatitude = 0.16;
        const deltaLongitude = 0.16 / Math.max(0.25, Math.cos(centre.latitude * Math.PI / 180));
        for (const [north, east] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const bias = {
            latitude: centre.latitude + north * deltaLatitude,
            longitude: centre.longitude + east * deltaLongitude,
          };
          const widenedSearches = await Promise.allSettled(
            terms.slice(baseTerms.length).map(item => collect(item, bias, '')),
          );
          failedSearches += widenedSearches.filter((result) => result.status === 'rejected').length;
        }
      }
    }
    if (!successfulSearches && failedSearches) {
      const firstFailure = [...initialSearches].find((result) => result.status === 'rejected');
      throw firstFailure?.reason || new Error('Every Planner place search failed.');
    }
    return {
      results: [...found.values()].filter(venue => (venue.rating == null || Number(venue.rating) >= 4) &&
        Number.isFinite(venue.latitude) && Number.isFinite(venue.longitude))
        .map(venue => {
          const {
            photoName,
            photoNames,
            photoCount,
            photoAttributions,
            primaryPhotoPath,
            ...venueWithoutPhotoReferences
          } = venue;
          return venueWithoutPhotoReferences;
        }),
      partialResults: failedSearches > 0,
    };
  });
  return {
    ...stored.value,
    expiresAt: stored.ts + TTL,
    stage: wide ? 'wide' : 'near',
  };
}
