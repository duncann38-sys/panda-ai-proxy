import {
  applyVenuePhotoGuard,
  getVenuePhotos,
  isValidPlaceId,
  sendVenuePhotoError,
} from '../../../_venue-photos.js';
import { createHash } from 'node:crypto';

export default async function handler(req, res) {
  if (applyVenuePhotoGuard(req, res)) return;

  const placeId = req.query.placeId;
  if (!isValidPlaceId(placeId)) {
    res.status(400).json({ error: 'Choose a valid Google venue.' });
    return;
  }

  try {
    const refresh = req.query.refresh === '1';
    const allPhotos = await getVenuePhotos(placeId, { refresh });
    let limit = allPhotos.length;
    if (req.query.limit !== undefined) {
      const requestedLimit = Number(req.query.limit);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10) {
        res.status(400).json({ error: 'Choose a photo limit between 1 and 10.' });
        return;
      }
      limit = requestedLimit;
    }
    const photos = allPhotos.slice(0, limit);
    const encodedPlaceId = encodeURIComponent(placeId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json({
      photos: photos.map((photo, index) => ({
        path: '/api/partner/venues/' + encodedPlaceId + '/photos/' + index + '/image?revision='
          + createHash('sha256').update(photo.name).digest('hex').slice(0, 16),
        attribution: photo.attribution,
      })),
    });
  } catch (error) {
    sendVenuePhotoError(res, error);
  }
}
