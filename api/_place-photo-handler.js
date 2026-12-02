const GOOGLE_PHOTO_TIMEOUT_MS = 8_000;
const PHOTO_DELIVERY_ERROR = 'Google photo delivery is temporarily unavailable.';

function recordPhotoFailure(logFailure, fields) {
  try {
    logFailure({ event: 'place_photo_failure', ...fields });
  } catch {
    // Diagnostics must never interrupt the public photo response.
  }
}

function upstreamPhotoFailure(status) {
  if ([400, 404, 410].includes(status)) {
    return { status: 410, code: 'photo_reference_expired' };
  }
  if (status === 429) return { status: 429, code: 'rate_limited' };
  if (status === 408) return { status: 504, code: 'upstream_timeout' };
  return { status: 502, code: 'upstream_unavailable' };
}

function safeErrorName(error) {
  return typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(error.name)
    ? error.name
    : 'Error';
}

function safeReason(reason) {
  return typeof reason === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(reason)
    ? reason
    : 'unknown';
}

export function createPlacePhotoHandler({
  guard,
  fetchImage,
  getStore,
  consumeBudget,
  getApiKey,
  getDailyLimit = () => process.env.PANDA_DAILY_PHOTO_LIMIT,
  createTimeoutSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
  logFailure = (fields) => console.error(JSON.stringify(fields)),
} = {}) {
  return async function placePhotoHandler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');

    let stage = 'request_guard';
    try {
      if (guard(req, res, {
        methods: ['GET', 'OPTIONS'],
        limit: true,
        rateLimitBucket: 'google-place-photos',
        maxPerWindow: 150,
      })) return;

      const query = req?.query || {};
      const name = typeof query.name === 'string' ? query.name : '';
      const requestedMax = Number.parseInt(String(query.max || '800'), 10) || 800;
      const max = Math.max(1, Math.min(requestedMax, 1600));
      if (!name || name.length > 2048 || !/^places\/[^/]+\/photos\/[^/]+$/.test(name)) {
        res.status(400).json({ error: 'bad photo name' });
        return;
      }

      stage = 'configuration';
      const mapsKey = getApiKey();
      if (!mapsKey) {
        recordPhotoFailure(logFailure, { stage, reason: 'google_maps_key_missing' });
        res.status(503).json({ error: PHOTO_DELIVERY_ERROR, code: 'photo_unavailable' });
        return;
      }

      stage = 'daily_budget';
      const budget = await consumeBudget(
        getStore(),
        'photos',
        getDailyLimit(),
      );
      if (!budget.allowed) {
        if (budget.reason !== 'limit') {
          recordPhotoFailure(logFailure, { stage, reason: safeReason(budget.reason) });
        }
        res.status(budget.reason === 'limit' ? 429 : 503).json({
          error: PHOTO_DELIVERY_ERROR,
          code: budget.reason === 'limit' ? 'rate_limited' : 'photo_unavailable',
        });
        return;
      }

      stage = 'google_photo_fetch';
      const encodedName = name.split('/').map((part) => encodeURIComponent(part)).join('/');
      const url =
        `https://places.googleapis.com/v1/${encodedName}/media` +
        `?maxWidthPx=${max}&maxHeightPx=${max}`;
      const response = await fetchImage(
        url,
        {
          headers: { 'X-Goog-Api-Key': mapsKey },
          signal: createTimeoutSignal(GOOGLE_PHOTO_TIMEOUT_MS),
        },
        { retries: 0 },
      );
      if (!response.ok) {
        const failure = upstreamPhotoFailure(response.status);
        recordPhotoFailure(logFailure, {
          stage,
          upstreamStatus: response.status,
          reason: failure.code,
        });
        const retryAfter = response.headers.get('retry-after');
        if (failure.status === 429 && retryAfter) res.setHeader('Retry-After', retryAfter);
        res.status(failure.status).json({
          error: PHOTO_DELIVERY_ERROR,
          code: failure.code,
        });
        return;
      }

      stage = 'image_body';
      const body = Buffer.from(await response.arrayBuffer());
      res.setHeader('Content-Type', response.headers.get('content-type') || 'image/jpeg');
      res.status(200).send(body);
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      recordPhotoFailure(logFailure, {
        stage,
        errorName: safeErrorName(error),
        ...(Number.isInteger(error?.status) ? { errorStatus: error.status } : {}),
        ...(typeof error?.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(error.code)
          ? { errorCode: error.code }
          : {}),
      });
      res.status(timedOut ? 504 : 503).json({
        error: PHOTO_DELIVERY_ERROR,
        code: timedOut ? 'upstream_timeout' : 'photo_unavailable',
      });
    }
  };
}
