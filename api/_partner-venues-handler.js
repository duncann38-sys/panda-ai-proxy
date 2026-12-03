function safeErrorName(error) {
  return typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(error.name)
    ? error.name
    : 'Error';
}

function recordFailure(logFailure, stage, error) {
  try {
    logFailure({
      event: 'partner_venues_failure',
      stage,
      errorName: safeErrorName(error),
      ...(Number.isInteger(error?.status) ? { errorStatus: error.status } : {}),
    });
  } catch {
    // Diagnostics must not break the public venue response.
  }
}

export function createPartnerVenuesHandler({
  applyVenueGuard,
  readCoordinates,
  searchVenueListings,
  sendVenueError,
  getBangingDirectory,
  getPlannerPool,
  logFailure = (fields) => console.error(JSON.stringify(fields)),
} = {}) {
  return async function partnerVenuesHandler(req, res) {
    let stage = 'request_guard';
    try {
      const query = req?.query && typeof req.query === 'object' ? req.query : {};
      if (applyVenueGuard(req, res, { limit: true })) return;

      stage = 'route_selection';
      if (query.planner_pool === '1') {
        stage = 'planner_validation';
        const origin = readCoordinates(query);
        const area = typeof query.area === 'string' ? query.area.trim() : '';
        const mode = query.mode;
        const morningOption = query.morningOption === 'proper-brekkie' ? 'proper-brekkie' : 'on-the-go';
        if ((!origin && !area) || area.length > 80 || !['morning', 'lunch', 'night'].includes(mode) ||
          !['near', 'wide'].includes(query.stage)) {
          res.status(400).json({ error: 'Choose a planner area and mode.' });
          return;
        }
        try {
          stage = 'planner_directory';
          const body = await getPlannerPool({
            origin, area, mode, morningOption, wide: query.stage === 'wide',
          });
          res.setHeader('Cache-Control', 'private, max-age=60');
          res.status(200).json(body);
        } catch (error) {
          recordFailure(logFailure, stage, error);
          res.setHeader('Retry-After', '60');
          sendVenueError(res, error, 'The nearby planner selection is refreshing. Please try again shortly.');
        }
        return;
      }

      if (query.banging === '1') {
        stage = 'banging_validation';
        const origin = readCoordinates(query);
        const ids = typeof query.premium_ids === 'string' ? query.premium_ids.split(',').filter(Boolean) : [];
        if (!origin || ids.length > 10 || ids.some(id => !/^[A-Za-z0-9_-]{8,256}$/.test(id))) {
          res.status(400).json({ error: 'A current location and valid Premium venues are required.' });
          return;
        }
        try {
          stage = 'banging_directory';
          const body = await getBangingDirectory(origin, [...new Set(ids)]);
          res.setHeader('Cache-Control', 'private, no-store');
          res.status(200).json(body);
        } catch (error) {
          recordFailure(logFailure, stage, error);
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('Retry-After', '3');
          sendVenueError(res, error, 'The luxury Banging selection is refreshing. Please try again shortly.');
        }
        return;
      }

      stage = 'venue_validation';
      const searchQuery = typeof query.query === 'string' ? query.query.trim() : '';
      if (searchQuery.length < 2 || searchQuery.length > 120) {
        res.status(400).json({ error: 'Enter a venue name or UK area between 2 and 120 characters.' });
        return;
      }

      const locationBias = readCoordinates(query);
      try {
        stage = 'venue_search';
        const results = await searchVenueListings(searchQuery, locationBias);
        // Place search responses can include expiring Google Places photo names.
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json({ query: searchQuery, results });
      } catch (error) {
        sendVenueError(res, error, 'Venue search could not complete right now. Please try again.');
      }
    } catch (error) {
      recordFailure(logFailure, stage, error);
      if (res.headersSent || res.writableEnded) return;
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Retry-After', '3');
      const message = stage.startsWith('banging')
        ? 'The luxury Banging selection is refreshing. Please try again shortly.'
        : 'Venue search could not complete right now. Please try again.';
      res.status(503).json({ error: message });
    }
  };
}
