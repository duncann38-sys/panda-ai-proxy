import { applyVenueGuard } from '../_venue-live.js';
import { createPlannerLocationHandler } from '../_planner-location.js';

const handler = createPlannerLocationHandler({
  applyGuard: applyVenueGuard,
  apiKey: () => process.env.GOOGLE_MAPS_API_KEY || '',
});

export default handler;
