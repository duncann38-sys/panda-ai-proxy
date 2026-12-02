// Panda — shared request guard: origin allow-list (CORS) + rate limiting. (ESM)
const NATIVE_APP_ORIGINS = new Set(['null', 'capacitor://localhost', 'ionic://localhost']);
const LOCAL_APP_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;

const ALLOWED_ORIGINS = [
  'https://duncann38-sys.github.io',
  'https://bbfb166e-b180-43a7-a542-83c501c07b45-00-2u9xn7rdnqdst.archer.replit.dev',
  'https://bbfb166e-b180-43a7-a542-83c501c07b45-00-2u9xn7rdnqdst.expo.archer.replit.dev',
  'https://pandaindustry.co',
  'https://www.pandaindustry.co',
  'https://shariah.pandaindustry.co',
];

const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 15;
const MAX_TRACKED_CLIENTS = 5000;
export const PANDA_AI_MAX_PER_MINUTE = 120;
export const PARTNER_MAX_PER_MINUTE = 300;
export const PHOTO_MAX_PER_MINUTE = 600;
const hits = new Map();
let requestsSinceCleanup = 0;

function pruneExpiredHits(now) {
  requestsSinceCleanup += 1;
  if (hits.size < MAX_TRACKED_CLIENTS && requestsSinceCleanup < 256) return;
  requestsSinceCleanup = 0;
  for (const [ip, record] of hits) {
    if (now - record.start > WINDOW_MS) hits.delete(ip);
  }
}

export function rateLimited(req, now = Date.now(), { bucket = 'default', maxPerWindow = MAX_PER_WINDOW } = {}) {
  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  pruneExpiredHits(now);
  const key = `${bucket}:${ip}`;
  const rec = hits.get(key);
  if (!rec || now - rec.start > WINDOW_MS) {
    if (!rec && hits.size >= MAX_TRACKED_CLIENTS) return true;
    hits.set(key, { start: now, count: 1 });
    return false;
  }
  rec.count++;
  return rec.count > maxPerWindow;
}

export function resetRateLimitForTests() {
  hits.clear();
  requestsSinceCleanup = 0;
}

export function applyGuard(req, res, { methods = ['POST', 'OPTIONS'], limit = true, rateLimitBucket = 'default', maxPerWindow = MAX_PER_WINDOW } = {}) {
  const origin = req.headers.origin || '';
  // Installed mobile bundles can identify their local JS runtime as null or localhost.
  // These endpoints are public and separately rate-limited; admit those app origins
  // while continuing to reject unrelated web origins.
  const isAllowed =
    ALLOWED_ORIGINS.includes(origin) ||
    NATIVE_APP_ORIGINS.has(origin) ||
    LOCAL_APP_ORIGIN.test(origin);

  if (isAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGINS[0]);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') { res.status(204).end(); return true; }

  if (!methods.includes(req.method)) {
    res.status(405).json({ error: 'method_not_allowed' });
    return true;
  }

  if (origin && !isAllowed) {
    res.status(403).json({ error: 'forbidden_origin' });
    return true;
  }

  if (limit && rateLimited(req, Date.now(), { bucket: rateLimitBucket, maxPerWindow })) {
    res.status(429).json({ error: 'rate_limited' });
    return true;
  }

  return false;
}
