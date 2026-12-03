import {
  applyVenueGuard,
  getPlannerRouteDurations,
  isValidPlaceId,
  readCoordinates,
  sendVenueError,
} from '../_venue-live.js';
import { PLANNER_ROUTE_DESTINATION_LIMIT } from '../_planner-route-matrix.js';

function logPlannerRouteFailure(mode, error) {
  const errorName = typeof error?.name === 'string'
    && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(error.name)
    ? error.name
    : 'Error';
  console.error(JSON.stringify({
    event: 'planner_route_failure',
    mode,
    errorName,
    ...(Number.isInteger(error?.status) ? { errorStatus: error.status } : {}),
  }));
}

export default async function handler(req, res) {
  if (applyVenueGuard(req, res, { limit: true })) return;

  const originPlaceId = String(req.query.originPlaceId || '');
  const originCoordinates = readCoordinates(req.query);
  const destinationIds = String(req.query.destinationPlaceIds || '')
    .split(',')
    .filter(Boolean);
  const mode = String(req.query.mode || '').toLowerCase();
  const travelMode = mode === 'walk'
    ? 'WALK'
    : mode === 'transit'
      ? 'TRANSIT'
      : mode === 'drive'
        ? 'DRIVE'
        : '';
  if (
    !(isValidPlaceId(originPlaceId) || originCoordinates)
    || destinationIds.length < 1
    || destinationIds.length > PLANNER_ROUTE_DESTINATION_LIMIT
    || destinationIds.some((placeId) => !isValidPlaceId(placeId))
    || !travelMode
  ) {
    res.status(400).json({ error: 'Choose a valid Planner route and nearby venues.' });
    return;
  }

  try {
    const durations = await getPlannerRouteDurations(
      isValidPlaceId(originPlaceId) ? { placeId: originPlaceId } : originCoordinates,
      destinationIds,
      travelMode,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json({
      mode,
      routes: destinationIds.map((placeId, index) => ({
        destinationId: placeId,
        durationMinutes: durations[index],
      })),
      source: 'google_routes',
    });
  } catch (error) {
    logPlannerRouteFailure(mode, error);
    sendVenueError(res, error, 'Planner route verification is unavailable right now.');
  }
}
