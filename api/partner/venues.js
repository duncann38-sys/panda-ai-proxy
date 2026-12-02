import {
  applyVenueGuard,
  readCoordinates,
  searchVenueListings,
  sendVenueError,
} from '../_venue-live.js';
import { getBangingDirectory } from '../_banging-directory.js';
import { getPlannerPool } from '../_planner-directory.js';
import { createPartnerVenuesHandler } from '../_partner-venues-handler.js';

export const maxDuration = 120;

export default createPartnerVenuesHandler({
  applyVenueGuard,
  readCoordinates,
  searchVenueListings,
  sendVenueError,
  getBangingDirectory,
  getPlannerPool,
});
