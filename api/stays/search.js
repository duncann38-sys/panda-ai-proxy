import { applyGuard } from '../_guard.js';
import { customerIpFromRequest, searchExpediaStays } from '../_expedia-travel-redirect.js';

export const maxDuration = 30;

function readRequestBody(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export default async function staySearchHandler(req, res) {
  if (applyGuard(req, res, {
    methods: ['POST', 'OPTIONS'],
    rateLimitBucket: 'expedia_stays',
    maxPerWindow: 12,
  })) return;

  res.setHeader('Cache-Control', 'private, no-store');
  const body = readRequestBody(req.body);
  try {
    const result = await searchExpediaStays(body, {
      customerIp: customerIpFromRequest(req),
    });
    res.status(200).json({ ok: true, ...result });
  } catch (error) {
    const code = String(error?.code ?? '');
    if (code === 'stay_search_invalid') {
      res.status(400).json({ ok: false, error: 'invalid_stay_search', reason: error.reason });
      return;
    }
    if (code === 'expedia_not_configured') {
      res.status(503).json({ ok: false, error: 'expedia_not_configured' });
      return;
    }
    const status = error?.status === 429 ? 503 : 502;
    console.error(JSON.stringify({
      event: 'expedia_stays_failure',
      code: /^[a-z0-9_]{1,48}$/.test(code) ? code : 'expedia_provider_error',
      status: Number.isInteger(error?.status) ? error.status : undefined,
    }));
    res.setHeader('Retry-After', '30');
    res.status(status).json({ ok: false, error: 'expedia_unavailable' });
  }
}
