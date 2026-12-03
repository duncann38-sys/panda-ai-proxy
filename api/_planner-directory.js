import { searchVenueListings } from './_venue-live.js';
import { refresh } from './_banging-directory.js';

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

export async function getPlannerPool({ origin, area, mode, morningOption, wide }) {
  const centre = origin ? {
    latitude: Math.round(origin.latitude * 100) / 100,
    longitude: Math.round(origin.longitude * 100) / 100,
  } : null;
  const option = mode === 'morning' && morningOption === 'proper-brekkie' ? 'proper-brekkie' : 'on-the-go';
  const baseTerms = plannerSearchTerms(mode, option, false);
  const extraTerms = wide ? plannerSearchTerms(mode, option, true).slice(baseTerms.length) : [];
  const terms = [...baseTerms, ...extraTerms];
  const key = `planner-pool-v5:${mode}:${option}:${area.toLowerCase()}:${centre?.latitude}:${centre?.longitude}:${wide ? 'wide' : 'near'}`;
  const stored = await refresh(key, async () => {
    const found = new Map();
    const collect = async ({ term, role }, bias, namedArea = area) => {
      const query = namedArea ? `${term} in ${namedArea}` : term;
      const results = await searchVenueListings(query, bias, {
        ttlMs: TTL,
        rankByDistance: Boolean(bias),
        includePhotos: false,
      });
      for (const result of results) {
        const previous = found.get(result.id);
        found.set(result.id, {
          ...previous,
          ...result,
          plannerRoles: [...new Set([...(previous?.plannerRoles || []), role])],
        });
      }
    };
    await Promise.all(terms.map(item => collect(item, centre)));
    if (wide) {
      if (!area && centre) {
        // Widen current-location searches only after the nearby pool is exhausted.
        const deltaLatitude = 0.16;
        const deltaLongitude = 0.16 / Math.max(0.25, Math.cos(centre.latitude * Math.PI / 180));
        for (const [north, east] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const bias = {
            latitude: centre.latitude + north * deltaLatitude,
            longitude: centre.longitude + east * deltaLongitude,
          };
          await Promise.all(terms.slice(mode === 'night' ? 4 : 3).map(item => collect(item, bias, '')));
        }
      }
    }
    return [...found.values()].filter(venue => (venue.rating == null || Number(venue.rating) >= 4) &&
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
      });
  });
  return { results: stored.value, expiresAt: stored.ts + TTL, stage: wide ? 'wide' : 'near' };
}
