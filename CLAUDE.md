@AGENTS.md

# ResyBot — Claude Code Context

## Project overview

Self-hosted NYC restaurant reservation sniper. Users sign in with Google, store their Resy credentials (AES-256-GCM encrypted) and OpenTable bearer token (AES-256-GCM encrypted). A 1-minute cron (cron-job.org) fires `GET /api/cron/snipe`.

**Three booking modes (both Resy and OpenTable):**
- **SNIPE** — fires once at scheduled `snipeAt` time, polls the API for 10 seconds. On miss, auto-falls back to WATCH mode instead of marking FAILED.
- **WATCH** — polls every cron tick for cancellations, stays WATCHING until booked or date passes.
- **Book Now** — immediate on-demand snipe via `POST /api/targets/[id]/snipe`. On miss, also auto-falls back to WATCH.

## Stack

- **Next.js 16** App Router + TypeScript + Tailwind CSS
- **NextAuth v5** with Google OAuth and PrismaAdapter
- **Prisma 7** + Supabase Postgres via `PrismaPg` driver adapter (`@prisma/adapter-pg` + `pg`). Migrated off Neon (Jul 2026) because Neon's compute-hour free tier can't sustain an always-on 1-min-poll workload — see the DB hosting note below
- **Resend** for email notifications (lazy-instantiated to avoid build-time errors)
- **AES-256-GCM** encryption via Node.js `crypto`
- **cron-job.org** for 1-minute polling (Vercel Hobby plan blocks sub-daily crons)

## Critical gotchas

- DB connects via `@prisma/adapter-pg` (`PrismaPg`) to Supabase's poolers. **Runtime (`DATABASE_URL`)** = transaction pooler, port **6543**, `?pgbouncer=true` (IPv4; Vercel has no IPv6). **Migrations / `db push` (`DIRECT_URL`)** = session pooler, port **5432**. Do NOT use the direct `db.<ref>.supabase.co` URL — it's IPv6-only and unreachable from Vercel and most local machines
- Prisma 7 no longer allows `url`/`directUrl` in `schema.prisma` — the datasource block is bare `provider = "postgresql"`; connection URLs live in `prisma.config.ts` (`datasource.url` = `DIRECT_URL ?? DATABASE_URL`) and are passed to the client via the adapter in `lib/db.ts`
- **Schema changes use `prisma db push`, NOT migration files.** There is no `prisma/migrations/` folder and no `migrations` block in `prisma.config.ts` — `db push` syncs the schema directly (the `_prisma_migrations` table doesn't exist). Do NOT run `prisma migrate deploy`/`dev`. To change the schema: edit `schema.prisma` → `npx prisma db push` → `npx prisma generate`
- Nested Prisma `include`s were flattened into separate queries for the old Neon HTTP adapter; harmless on standard Postgres, kept as-is
- `middleware.ts` is renamed to `proxy.ts` in Next.js 16; export must be `auth as proxy`
- `prisma/schema.prisma` has NO `url = env(...)` in the datasource block; URL is passed via the adapter in `lib/db.ts`
- `prisma.config.ts` loads `.env.local` via `config({ path: ".env.local" })` — NOT `import "dotenv/config"` which only reads `.env`
- Build script is `prisma generate && next build` — required for Vercel to generate the Prisma client
- `vercel.json` is `{}` — Hobby plan blocks sub-daily crons; use cron-job.org with `Authorization: Bearer <CRON_SECRET>`
- `new Resend()` must be wrapped in a lazy function to avoid build-time throws when `RESEND_API_KEY` isn't set
- Nested Prisma `include` (e.g. `user: { include: { resyCredential: true } }`) must be flattened into separate queries even with the WebSocket adapter — use `findUnique`/`findMany` separately

## Resy API

- Public key: `VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5`
- Login: `POST /3/auth/password`
- Find slots: `GET /4/find`
- Slot details (book token): `GET /3/details`
- Book: `POST /3/book`
- Venue search: `POST /3/venuesearch/search`

## OpenTable API (mobile API — fully working)

Base: `https://mobile-api.opentable.com`
Auth: Bearer token extracted from iOS app via Proxyman HAR capture (no client_id/secret needed)

**Critical implementation details:**
- Slots are at `data.availability.availability.timeslots` — NOT `data.suggestedAvailability` (which is always empty)
- The `availabilityToken` query param MUST be set to `eyJ2IjozLCJtIjowLCJwIjowLCJzIjowLCJuIjowfQ` (base64 of `{"v":3,"m":0,"p":0,"s":0,"n":0}`) — without it, the API returns 0 slots
- The `diningAreaId` in lock/book must come from `slot.diningAreas[0].id` (real ID like `"100618"`), NOT hardcoded `"1"` — using `"1"` causes `NOT_AVAILABLE` from the lock endpoint
- Some restaurants require a credit card hold (`requiresCreditCard: true, creditCardPolicyType: "HOLD"`) — the user's default wallet card (Spreedly token) is fetched during onboarding and stored encrypted; passed as `creditCardLock` in the lock and book requests
- Two-step booking: lock slot → POST reservation (lock expires after ~30s)
- User profile (gpid, customerId, phone, default wallet card) fetched automatically during OT onboarding via `GET /api/v3/user/?loadInvitations=1`

**Endpoints in use:**
- User profile: `GET /api/v3/user/?loadInvitations=1`
- Availability: `GET /api/v3/restaurant/{id}?dateTime=...&partySize=...&availabilityToken=...&allowPop=true&partnerId=84&...`
- Lock: `POST /api/v1/reservation/{restaurantId}/lock`
- Book: `POST /api/v3/reservation/{restaurantId}`
- Search: `PUT /api/v4/personalize/autocompleteInterspersed`

**OT onboarding flow:** User pastes bearer token into OTProfileModal → app calls `POST /api/ot-profile` → fetches `GET /api/v3/user/?loadInvitations=1` → stores encrypted bearer + gpid + customerId + phone + default wallet card (Spreedly token + last4) in `OTGuestProfile`

**Bearer token expiry:** Unknown — likely long-lived (weeks/months). The token is a static credential minted at OT-app login; there is NO refresh/login endpoint to automate against (OT login is behind Akamai bot detection — `bm_sv` cookie + `X-OT-SessionId`), so a fresh capture is always manual. When it dies, re-capture from Proxyman and either paste into the OT modal or run `node scripts/update-ot-token.mjs <bearerToken> [email]` (mirrors the `ot-profile` POST — validates, fetches profile, encrypts, clears the expiry flag).

**Token-expiry detection + alert:** OT calls retry a `401` once (`otFetch` in `lib/opentable.ts`) before throwing `OTAuthError`. Then `flagOTTokenExpired(userId, email)` in `lib/otAuth.ts` sets `OTGuestProfile.bearerExpiredAt` and emails the user (`sendOTTokenExpired`) — deduped by a conditional `updateMany(where: { bearerExpiredAt: null })`, and at most one email per day per token (`bearerAlertedAt`). Expired OT targets are NOT marked FAILED — they stay alive and resume once the user reconnects (expiry isn't the target's fault). The dashboard shows a red "OpenTable disconnected — reconnect" banner (`otTokenExpired` prop). The flag is cleared when a fresh token is stored, or when a later call with the saved token succeeds (`clearOTTokenExpired` — the 401 was a false alarm). `bearerSavedAt` records when the token was pasted and `lastTokenDays` how long the previous one lasted; both show in the OT modal.

**Block detection + backoff:** `403`/`428`/`429` on availability, or `428`/`429` on lock/book, throws `OTBlockedError`: OpenTable is refusing automated requests, which is NOT token expiry. The request isn't retried. `flagOTBlocked` sets `OTGuestProfile.blockedUntil` to 24h ahead (the cron skips that user's OT watches until then, then checks again) and emails once per blocked stretch (`blockedAlertedAt`). Scheduled OT snipes still try at their time but stop at the first refusal. Any successful call clears both fields via `markOTWorking`. Do not add workarounds for the block.

## Row Level Security

RLS is enabled on every `public` table with no policies (Jan 2027), so Supabase's public API can't read them. The app connects as `postgres`, which bypasses RLS. `prisma db push` does NOT enable it on new tables: run `ALTER TABLE "public"."NewTable" ENABLE ROW LEVEL SECURITY;` whenever you add one.

## Community release notes

Shared, user-editable layer on top of the static curated list in `lib/restaurants.ts`. Stored in the `VenueReleaseNote` table, keyed by **normalized name + platform** (`venueNameKey()` — lowercased, whitespace-collapsed) so notes survive Resy venueId churn. Any signed-in user can add/edit a note from the **Add Target modal** (the blue "Release info" box → "Add note"/"Edit").

- **Community overrides curated:** when a note exists, it replaces the displayed `releaseNotes`. If the note also sets `releaseTime`/`daysOut`, those override the static values and feed `suggestSnipeTime()` so the auto-suggested Snipe At recomputes from the corrected drop time. Static `restaurants.ts` is untouched — it still seeds the editor defaults and powers restaurants with no community note.
- `/api/venues/lookup` batch-fetches notes for all results and overlays them (non-fatal try/catch — falls back to static data).
- `releaseTime` validated as `HH:MM` 24h ET; `daysOut` validated 0–365; note text max 1000 chars. Last editor's name/id stored for attribution.

## Live availability preview

In **Book Now and Watch** modes, the Add Target modal auto-fetches current openings once a venue + date are set (400ms debounced; re-runs on date/party/platform/venue change — NOT in Scheduled mode, where the table isn't released yet). `GET /api/venues/availability` reuses the snipe handler's `findSlots`/`findOTSlots` (Resy patio/outdoor skipped, same as `pickBestSlot`) and returns unique `HH:MM` times — no booking happens. Preferred-time chips that are open get an emerald ring + ● dot; open times outside the standard chip set appear in an "Other times open now" row (tap to add). Not auto-polled — user clicks "refresh". Each check is a real outbound call from Vercel's shared IP (see scaling ceiling).

## Clickable venue links

Restaurant names on dashboard cards (`TargetCard`) link to the platform venue page, opening in a new tab. **OpenTable** → direct by-id profile `opentable.com/restaurant/profile/{venueId}` (prefilled date + party). **Resy** has no public by-id URL and we don't store the slug, so it deep-links to NYC search prefilled with name/date/seats — lands on/near the venue. (Follow-up if needed: store Resy `url_slug` at creation time for a direct link.)

## Inline target editing

Active targets (PENDING/SNIPING/WATCHING) have an **Edit** button on the card opening an inline editor for `partySize` + `preferredTimes`. **WATCHING targets** additionally get date inputs to edit the reservation `date` and range `dateEnd` (same "through" UI as Add Target; blank end clears the range). Saves via `PATCH /api/targets/[id]`. Click-order is preserved and newly-toggled times append — consistent with the no-auto-sort rule. The PATCH route validates `date`/`dateEnd` (parse, end ≥ start, span ≤ 14 days, single-day range collapses to null; `dateEnd: null` clears it). `snipeAt` is also PATCH-able server-side but not yet exposed in the UI.

## Preferred time priority

Default order (8–8:30pm first, then 7:30–9pm):
`["20:00", "20:15", "20:30", "19:30", "19:45", "20:45", "21:00"]`

Times are tried in array order — **NO automatic sort**. The UI preserves click order. Patio/outside/outdoor table types are always skipped. **No fallback** — if none of the preferred times have a slot, nothing is booked (fallback was removed to prevent booking unwanted times).

## Watch mode expiry

Watch targets stop at **noon on the reservation date**. The `date` field is stored as `YYYY-MM-DDT12:00:00` (noon local). The cron only picks up targets where `date >= now`, and auto-expires (marks FAILED) where `date < now`. This gives you the morning of the reservation to make other plans if the bot didn't find anything.

## Watch date range (multi-day watch)

Watch targets can span a **date range** via the optional nullable `dateEnd` column (`date` → `dateEnd` inclusive; null = single-day watch, fully backward compatible). Scheduled snipe is single-day only — a drop fires at one time for one date. On each cron tick, `watchDateStrings(target)` in `app/api/cron/snipe/route.ts` yields the `YYYY-MM-DD` days to check (from today or `date`, whichever is later, through `dateEnd`), chronological, **capped at a 14-day span** (`MAX_WATCH_SPAN_DAYS`) = 15 inclusive calendar days, to bound per-tick API calls against the single-IP scaling ceiling. The generator loop caps at `MAX_WATCH_SPAN_DAYS + 1` inclusive days so the cap matches the span validation (a span of N is N+1 days); both `POST /api/targets` and `PATCH /api/targets/[id]` import the same constant so the enforced limit and the checked limit can't drift. The watch loop (both Resy and OT) checks each day in order and **books the first day** with a matching preferred time → status BOOKED, target done (one reservation total). Expiry, the WATCH-fetch query, and auto-FAILED all key off the effective end (`dateEnd ?? date`), not `date`. The `POST /api/targets` route validates `dateEnd` (WATCH only): must parse, be ≥ `date`, span ≤ `MAX_WATCH_SPAN_DAYS`; a single-day range collapses to null. The Add Target modal shows a "through" end-date input in Watch mode; `TargetCard` renders `date – dateEnd`. The range is also editable inline on WATCHING targets (see Inline target editing above).

## Auto-fallback behavior

When a SNIPE target misses (no slots found in the 10s window), the cron handler automatically switches it to `mode=WATCH, status=WATCHING` if the reservation date is still in the future. Same applies to on-demand Book Now snipes. **Try Now on a scheduled target is the exception:** if its `snipeAt` is still in the future, a miss returns it to PENDING so the scheduled snipe still fires. Try Now is refused (409) in the last 90s before `snipeAt`. Only marks FAILED if the reservation date has passed.

## Notification emails

Emails only ever go to the account owner's address. `notificationEmail` is set from the session at creation and re-resolved from `User.email` at send time; client-supplied addresses are ignored. All interpolated values in `lib/notify.ts` go through `esc()`.

## DB enums

```
TargetMode:   SNIPE | WATCH
TargetStatus: PENDING | SNIPING | WATCHING | BOOKED | FAILED | CANCELLED
Platform:     RESY | OPENTABLE
```

## Important files

| File | Purpose |
|---|---|
| `lib/resy.ts` | Resy API client — login, findSlots, pickBestSlot, bookSlot |
| `lib/opentable.ts` | OpenTable mobile API client — findOTSlots, pickBestOTSlot, bookOTSlot, searchOTVenues |
| `lib/db.ts` | Prisma client with `PrismaPg` adapter (Supabase Postgres) |
| `lib/crypto.ts` | AES-256-GCM encrypt/decrypt |
| `lib/restaurants.ts` | 27 curated NYC restaurants + `suggestSnipeTime()`. Includes `platform` field — Don Angie is OT-only |
| `lib/notify.ts` | Lazy Resend email notifications — incl. `sendOTTokenExpired` |
| `lib/otAuth.ts` | `flagOTTokenExpired` / `clearOTTokenExpired` — set or clear `OTGuestProfile.bearerExpiredAt`; emails on expiry. `flagOTBlocked` / `markOTWorking` — pause on a block, clear on success |
| `lib/auth.ts` | NextAuth v5 config |
| `app/api/cron/snipe/route.ts` | Cron handler — processes SNIPE + WATCH targets for both platforms, auto-fallback |
| `app/api/targets/[id]/snipe/route.ts` | On-demand immediate snipe with auto-fallback (Resy + OT) |
| `app/api/targets/[id]/route.ts` | DELETE target; PATCH to edit `partySize`/`preferredTimes`/`snipeAt` or cancel (status=CANCELLED) |
| `app/api/venues/lookup/route.ts` | Venue search — curated list + Resy live search + OT mobile autocomplete; overlays community release notes |
| `app/api/venues/release-note/route.ts` | GET/POST shared community release notes (keyed by normalized name + platform) |
| `app/api/venues/availability/route.ts` | GET live bookable times for a venue/date/party (reuses findSlots/findOTSlots, no booking); powers Book Now/Watch availability preview |
| `app/api/ot-profile/route.ts` | GET/POST OT profile — stores encrypted bearer + wallet card token; returns `cardLast4` |
| `components/AddTargetModal.tsx` | Add target UI — Scheduled / Book Now / Watch modes; timezone selector (ET/CT/MT/PT); editable community release note; live availability highlighting; ✕ close button |
| `components/TargetCard.tsx` | Dashboard card — snipe time always displayed in ET; venue name links to platform page; inline Edit (party size + preferred times) for active targets |
| `components/OTProfileModal.tsx` | OT onboarding — paste bearer token; ✕ close button |
| `components/CredentialsModal.tsx` | Resy credentials modal — ✕ close button |
| `components/DashboardClient.tsx` | Dashboard shell — avatar dropdown menu (Resy, OT, Lookup, Sign out); dark mode default |
| `components/VenueLookup.tsx` | Venue lookup tool with curated sidebar |
| `proxy.ts` | Next.js 16 auth proxy (formerly middleware.ts) |
| `prisma.config.ts` | Loads `.env.local` for Prisma CLI commands |
| `prisma/schema.prisma` | DB schema — User, ResyCredential, OTGuestProfile, ReservationTarget, SnipeAttempt, VenueReleaseNote |

## Cron setup (cron-job.org)

URL: `https://resybot.vercel.app/api/cron/snipe`
Method: GET
Schedule: every 1 minute
Header: `Authorization: Bearer <CRON_SECRET>`

## DB hosting / cost

**Why Supabase, not Neon:** the 1-min cron queries the DB every tick (recovery updateMany, SNIPE claim, watch findMany, auto-expire), so the DB is effectively always-active. Neon's free tier bills by **compute-hours** (100/mo) and its compute only scale-to-zeros after 5 min idle — a 1-min poll keeps it awake 24/7 (~183 CU-hr/mo needed), exhausting the budget ~day 16 every month. Supabase's free tier is instead a **fixed always-on instance with no compute meter** (only pauses after 7 days of *total* inactivity, which the cron trivially prevents) → free indefinitely for an always-on workload. 500 MB storage limit, ample here.

**`SnipeAttempt` growth:** the one unbounded grower — one diagnostic row per watch/snipe per tick (~1440/day per active watch), and the 7-day target cleanup never touches attempts for *active* watches. The daily cleanup (first cron tick of UTC hour 0) **prunes `SnipeAttempt` rows older than 48h**. A plain DELETE leaves dead tuples — after a large manual purge, run `VACUUM FULL "SnipeAttempt"` to reclaim disk.

## OT bookedSlot format

OT stores `bookedSlot` as `"2026-07-10T20:00"` (ISO with `T`). Resy stores it as `"2026-07-10 20:00:00"` (space-separated). Any time display code must handle both — use `split("T")[1] ?? split(" ")[1]` to extract the time portion, and guard against `NaN` from `parseInt`.

## Multi-user scaling ceiling

The cron is a **single Vercel function invocation** that processes ALL users' targets concurrently via `Promise.allSettled` — work is NOT sharded across machines. Implications as user count grows:

- **Fine at small scale (≤~10 users):** data is fully isolated (every query filters by `userId`, per-user encrypted credentials), each user books with their own token, no booking-logic contention. No impact on success rate.
- **Degrades at dozens+ users hitting the same hot drops:**
  - One function instance runs every concurrent SNIPE's pre-warm sleep + 30s/500ms poll loop simultaneously → CPU/memory/event-loop contention can slow or OOM the instance, hurting everyone's snipe timing.
  - All outbound Resy/OT calls share Vercel's egress IP. Hundreds of availability calls/min from one IP is a bot-farm signature → risk of rate-limiting or IP block affecting ALL users. **This is the most dangerous scaling failure.**
  - Two users targeting the same restaurant/time compete with each other; no coordination.
- **Scaling fixes (only if going beyond a handful):** shard the cron across invocations (`/api/cron/snipe?shard=0..N`), and route outbound calls through rotating proxies to avoid the single-IP signature. Not worth doing preemptively.

## SevenRooms — SKIPPED

Tested 2026-06-25. Steps 1–5 (CSRF, widget info, availability, hold, Stripe setup intent) all work with plain fetch. The book endpoint returns `{"errors":["ReCaptcha server-side validation failed."]}` regardless — server-side reCAPTCHA v3 is required and cannot be bypassed without a real browser or a paid captcha-solving service. Most SR restaurants are also on Resy or OpenTable, so not worth the added complexity. No plans to implement.
