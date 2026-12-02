import {
  applyVenuePhotoGuard,
  getVenuePhotoImage,
  isValidPlaceId,
  sendVenuePhotoError,
} from '../../../../../_venue-photos.js';

const MAX_VENUE_PHOTOS = 10;

export default async function handler(req, res) {
  if (applyVenuePhotoGuard(req, res)) return;

  const placeId = req.query.placeId;
  const photoIndex = Number.parseInt(req.query.photoIndex, 10);
  const requestedDimension = req.query.max === undefined ? 900 : Number(req.query.max);
  if (!isValidPlaceId(placeId) || !Number.isInteger(photoIndex) || photoIndex < 0 || photoIndex >= MAX_VENUE_PHOTOS) {
    res.status(400).json({ error: 'Choose a valid Google venue photo.' });
    return;
  }
  if (!Number.isInteger(requestedDimension) || requestedDimension < 1 || requestedDimension > 1600) {
    res.status(400).json({ error: 'Choose a photo size between 1 and 1600 pixels.' });
    return;
  }

  try {
    const image = await getVenuePhotoImage(placeId, photoIndex, requestedDimension);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', image.contentType);
    res.status(200).send(image.body);
  } catch (error) {
    sendVenuePhotoError(res, error);
  }
}
