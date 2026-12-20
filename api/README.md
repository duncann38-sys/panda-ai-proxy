# panda-ai-proxy

Vercel serverless proxy that powers Panda's venue discovery + Panda AI.

- **`api/panda-ai.js`** — the single endpoint (`/api/panda-ai`).
  - `venuesOnly` mode → direct Google Places search for the Discover feed.
  - chat mode → Gemini (Vertex AI) decides via function-calling when to search venues.
- Holds the Google credentials server-side (`GOOGLE_MAPS_API_KEY`, `GOOGLE_SERVICE_ACCOUNT`) so no keys are exposed in the app.

## Panda Stays: Expedia Travel Redirect
`POST /api/stays/search` searches Expedia room inventory for the requested dates and guest count. The endpoint returns live room totals, nightly totals, guest ratings, photos, and safe Expedia checkout links. Panda keeps the search and hotel details branded as Panda, then opens checkout in an in-app browser. Airbnb remains a separate in-app browser search because Expedia inventory does not include Airbnb.

The route requires server-only Expedia partner credentials. Until both credentials are configured in Vercel, it returns `503 expedia_not_configured`; Panda shows no fabricated prices. Do not put these credentials in the mobile app, commit them, or paste them in chat. Set `EXPEDIA_EAN_ENVIRONMENT=production` only for approved production partner access; otherwise the route uses Expedia’s test host. Availability and rates are not cached and responses use `Cache-Control: private, no-store`.

The route validates date ranges (1–28 nights, within one year), accepts 1–8 adults and a 1–20 km radius, limits the search to 100 property IDs and 20 offers, and hides exact addresses or coordinates when Expedia marks a property location as obfuscated. It fetches property photos/content in parallel with date-specific availability after the initial location lookup. The per-instance guard limits this endpoint to 12 searches per IP per minute.

## Cost controls and caching
Standard Discover and Panda AI venue searches use `searchVenues()`, with a
30-minute Firestore cache keyed by query and a fine location grid. Distances are
recomputed per user. Banging uses a separate path and bypasses both process and
Firestore Google-result caches, so it does not reuse another user's Places results.
Places calls rely on Google Cloud quotas for provider-side hard limits. Gemini and
Google Routes retain their separate shared Firestore budgets.

Exact concurrent Gemini requests are coalesced, and successful raw Gemini responses
are retained for 15 seconds to absorb double taps and immediate network retries.
The cache key includes the complete request and rounded location context, so different conversations,
locations, instructions, or generation settings do not share a response.

An optional cross-instance Firestore cache stores only function-call-only Gemini
responses for five minutes. It never stores Panda's final conversational text.
This reduces repeated intent-routing calls without sharing personalised answers,
changing personality, or making opening hours and directions stale.

Venue listing and profile lookups use shared Firestore caches as well as bounded
in-process caches. Profiles retain the existing 15-minute freshness window because
they contain current opening information. Google photo names and bytes are not cached.
When a photo name is missing or expired, the partner photo endpoint fetches current
Places metadata on demand; a stale reference gets one metadata refresh and one bounded
image retry. Places metadata and photo-media requests use the per-warm-instance
user/IP guard (600 requests per minute) without a Firestore daily Places transaction.
Photo bytes remain private/no-store and are not served through the Vercel CDN.

Conversation compaction is opt-in and preserves complete user-led turns. When
`PANDA_COMPACT_CONVERSATION=true`, payloads retain the newest 24 content items up
to 60,000 serialized characters. With the flag
unset, Panda sends the full conversation exactly as before. This makes the initial
rollout backwards-compatible while allowing token controls to be canary-tested later.

Gemini and Google Routes daily request budgets are enforced through Firestore
transactions and shared by Vercel instances. Interactive Places requests rely on
Google Cloud daily and per-minute quotas instead of a second Firestore Places budget.
Banging also has a separate matrix-element cap. Google Cloud quotas remain the hard
billing stop for Places calls.

Interactive Panda AI and partner reads allow 120 requests per IP per minute; photo
endpoints allow 600. Other endpoints retain the 15-request default. These guards are
per warm instance and prune expired client records. If an instance already has 5,000
active client windows, previously unseen clients are conservatively limited until a
window expires; active allowances are never evicted or reset by high-cardinality
traffic. Shared daily budgets remain the cross-instance backstop for Gemini and
Google Routes calls.

These controls live in Panda's GitHub/Vercel backend. The Native app does not depend
on Replit at runtime. Successful mobile response shapes are unchanged; public error
responses retain `error` and now include stable machine-readable codes.

## Environment variables (Vercel → Settings → Environment Variables)
| Name | Purpose | Secret |
|---|---|---|
| `GOOGLE_MAPS_API_KEY` | Google Places API | yes |
| `EXPEDIA_EAN_API_KEY` | Expedia Travel Redirect API key | yes |
| `EXPEDIA_EAN_SHARED_SECRET` | Expedia signature secret | yes |
| `EXPEDIA_EAN_ENVIRONMENT` *(optional)* | Set to `production` for live inventory; defaults to the Expedia test environment | no |
| `GOOGLE_SERVICE_ACCOUNT` | Vertex AI / Gemini (JSON, one line) | yes |
| `FIREBASE_SERVICE_ACCOUNT` | Firestore cache — same JSON used by panda-partners-api | yes |
| `ALLOWED_ORIGIN` | CORS origin (e.g. https://duncann38-sys.github.io) | no |
| `PANDA_MODEL` *(optional)* | pin a Gemini model | no |
| `PANDA_LOCATION` *(optional)* | Vertex region (default us-central1) | no |
| `PANDA_DAILY_GEMINI_LIMIT` | Required shared logical Gemini-call budget per UTC day; missing configuration or unavailable Firestore skips Gemini and uses the existing fallback | no |
| `PANDA_DAILY_PLACES_LIMIT` | Optional daily cap for background discovery-index seeding; interactive Places calls rely on Google Cloud quotas | no |
| `PANDA_DAILY_ROUTES_LIMIT` | Required shared Google Routes request budget per UTC day; missing configuration or unavailable Firestore blocks route requests | no |
| `PANDA_COMPACT_CONVERSATION` *(optional)* | Set to `true` only after canary testing to enable conversation bounds | no |
| `PANDA_MAX_CONVERSATION_ITEMS` *(optional)* | Maximum recent conversation items sent to Gemini (default 24) | no |
| `PANDA_MAX_CONVERSATION_CHARS` *(optional)* | Maximum serialized conversation characters sent to Gemini (default 60000) | no |
| `PANDA_SHARED_GEMINI_CACHE` *(optional)* | Set to `true` after canary testing to share function-call-only Gemini results across Vercel instances | no |
| `PANDA_MAX_TOOL_ROUNDS` *(optional)* | Maximum Gemini tool rounds, clamped to 0–2; unset preserves the current value of 2 | no |
| `PANDA_MAX_OUTPUT_TOKENS` *(optional)* | Optional server ceiling for Gemini output tokens; unset preserves the caller's current setting | no |
| `PANDA_DAILY_CLIENT_AI_LIMIT` | Required per-client Gemini admission budget; missing configuration or unavailable Firestore skips Gemini and uses the existing fallback | no |
| `PANDA_CLIENT_HASH_SALT` | Required for the client Gemini budget; raw values are never stored and missing salt skips Gemini | yes |
| `PANDA_BANGING_DAILY_ROUTE_ELEMENTS` | Required maximum number of Banging transit-matrix elements per UTC day; missing configuration or unavailable Firestore blocks paid route calls | no |
| `PANDA_USAGE_METRICS` *(optional)* | Set to `true` to emit allowlisted cache/provider cost fields to Vercel logs; questions, coordinates and raw client identifiers are discarded | no |

## Dependencies (`package.json`)
```json
"dependencies": {
  "google-auth-library": "^9.0.0",
  "firebase-admin": "^12.0.0"
}
```

## Deploy
Push to the repo → Vercel auto-deploys. **Env var changes require a redeploy.**

## Verification
Run the offline cost-control tests without Google billing:

```bash
npm test
```

Once billing is restored, use a small canary:

1. Set conservative daily limits in Vercel Preview first.
2. Load the same feed twice within 30 minutes and confirm the second response is cached.
3. Submit the same Panda AI message twice quickly and confirm only one logical Gemini call is counted.
4. Force a very low Gemini budget and confirm Panda returns its existing fallback response.
5. Verify humour, location, nearest-first ordering, the 60 km boundary, photo eligibility,
   15-card cap, closing-time answers, pub crawls, and live transport before enabling limits in Production.

Firestore collections:

- `places_cache_v2` — shared Places results.
- `venue_search_cache_v1` — shared lightweight venue listings.
- `venue_profile_cache_v1` — shared 15-minute venue profiles.
- `gemini_function_cache_v1` — optional function-call-only Gemini responses.
- `panda_usage_budgets_v1` — UTC daily request counters.
- `panda_client_budgets_v1` — optional hashed-client daily AI counters.

## Rollout

1. Deploy code with daily limits, shared Gemini caching and conversation compaction unset. This enables exact in-process duplicate-call protection plus safe shared venue caching without blocking or trimming traffic.
2. Confirm the production endpoint response contract with a few canary requests after billing is restored.
3. Set budgets below the matching Google Cloud quotas, leaving capacity for operational checks.
4. Monitor cache-hit rate, fallback rate, Gemini calls per conversation, and Places calls per discovery session.
5. Raise budgets gradually as verified revenue and traffic grow.
