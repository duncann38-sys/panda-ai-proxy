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
  morning: {
    'on-the-go': [
      { term: 'coffee shops and cafes', role: 'coffee' },
      { term: 'bakeries and grab-and-go breakfast', role: 'coffee' },
      { term: 'Starbucks Pret and Black Sheep Coffee', role: 'coffee' },
      { term: 'specialty espresso bars and coffee kiosks', role: 'coffee' },
      { term: 'bagel croissant and breakfast sandwich counters', role: 'coffee' },
      { term: 'juice smoothie acai and porridge bars', role: 'coffee' },
    ],
    'proper-brekkie': [
      { term: 'sit-down breakfast restaurants', role: 'breakfast' },
      { term: 'brunch restaurants and breakfast cafes', role: 'breakfast' },
      { term: 'hotel breakfast and brunch', role: 'breakfast' },
      { term: 'bottomless brunch and weekend brunch venues', role: 'breakfast' },
      { term: 'all-day breakfast cafes and diners', role: 'breakfast' },
      { term: 'pancake waffle and egg breakfast restaurants', role: 'breakfast' },
      { term: 'healthy avocado brunch cafes', role: 'breakfast' },
    ],
  },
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
  morning: {
    'on-the-go': [
      { term: 'independent coffee shops and cafes', role: 'coffee' },
      { term: 'bakery cafes and breakfast sandwiches', role: 'coffee' },
      { term: 'hotel coffee lounges and patisseries', role: 'coffee' },
      { term: 'independent espresso bars and coffee kiosks', role: 'coffee' },
      { term: 'bagel shops croissant counters and breakfast sandwiches', role: 'coffee' },
      { term: 'juice bars smoothies acai and porridge to go', role: 'coffee' },
    ],
    'proper-brekkie': [
      { term: 'independent sit-down breakfast cafes', role: 'breakfast' },
      { term: 'all-day breakfast and brunch restaurants', role: 'breakfast' },
      { term: 'hotel restaurants serving breakfast', role: 'breakfast' },
      { term: 'British pub breakfasts and full English breakfast', role: 'breakfast' },
      { term: 'pancake houses waffle shops and egg cafes', role: 'breakfast' },
      { term: 'healthy brunch cafes with avocado and porridge', role: 'breakfast' },
    ],
  },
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
    const option = morningOption === 'proper-brekkie' ? 'proper-brekkie' : 'on-the-go';
    return [...roles.morning[option], ...(wide ? wideRoles.morning[option] : [])];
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
  const option = mode === 'morning' && morningOption === 'proper-brekkie' ? 'proper-brekkie' : 'on-the-go';
  const baseTerms = plannerSearchTerms(mode, option, false);
  const extraTerms = wide ? plannerSearchTerms(mode, option, true).slice(baseTerms.length) : [];
  const terms = [...baseTerms, ...extraTerms];
  const key = `planner-pool-v6:${mode}:${option}:${searchArea.toLowerCase()}:${centre?.latitude}:${centre?.longitude}:${wide ? 'wide' : 'near'}`;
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
            terms.slice(mode === 'night' ? 4 : 3).map(item => collect(item, bias, '')),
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
