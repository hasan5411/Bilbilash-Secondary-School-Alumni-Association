# Web Push Notifications (BSSAA)

Standards-based Web Push (VAPID) for the existing PWA. Push is a **delivery
channel behind the central notification service** — it does not create a second
notification system. Every automatic event that already calls
`notificationService` (notices, events, registrations, payments, jobs, help,
visions, polls, gallery, contributions, approvals) now also produces push
deliveries for members who enabled notifications on a device.

**Stage 3 status:** backend + database only, applied to the LOCAL database.
The service worker push handlers and the Profile/Admin UI are Stage 4 and are
NOT part of this code yet. No production change has been made.

## Data model

| Object | Purpose |
| --- | --- |
| `push_subscriptions` | One row per browser/device. `endpoint_hash = sha256(endpoint)` is UNIQUE, so re-subscribing upserts and a device that logs into another account transfers ownership. `is_active` is the only delete mechanism (rows are never removed on unsubscribe). |
| `push_deliveries` | Per-device attempt audit: `sent` / `failed` / `expired` / `skipped`. `notification_id`, `campaign_id`, `subscription_id`, `user_id` are nullable and `ON DELETE SET NULL`, so history survives account/subscription deletion. Stores **no** endpoints or keys. |
| `notifications.campaign_id` | Groups an admin broadcast's in-app copies. |
| `notifications.url` | Stored in-app destination (e.g. `/events/12`). The Stage 4 UI prefers this over client-side mapping. |

`ck_notif_type` was extended with `admin_broadcast`; every previously allowed
value is preserved.

## Migration (run BEFORE deploying this backend)

Local (already applied in Stage 3):

```bash
cd backend
npm run migrate:push
```

The runner is transactional and idempotent, and **refuses a non-local host**
unless `MIGRATE_ALLOW_REMOTE=1` is set. Supabase / production uses the
pasteable script (same statements):

```
database/migrations/2026-12-03_push_notifications.sql
```

Run it in the Supabase SQL Editor during an approved production window, then
deploy the backend. Fresh installs get the same shape from
`database/schema.postgresql.sql` via `npm run init-db`.

## Environment (Render backend only)

| Variable | Required | Notes |
| --- | --- | --- |
| `VAPID_PUBLIC_KEY` | for push | From `npx web-push generate-vapid-keys`. **Same pair** on every backend the frontend can reach (preview + production). |
| `VAPID_PRIVATE_KEY` | for push | SERVER-ONLY. Render env only — never Vercel, `VITE_*`, the DB, or Git. |
| `VAPID_SUBJECT` | for push | `mailto:…` or `https://…` contact address. |
| `PUSH_ENABLED` | no | `0` = kill switch (subscriptions kept, nothing sent). |
| `PUSH_DRY_RUN` | no | `1` = no network, no delivery rows. |
| `PUSH_CONCURRENCY` | no | Parallel sends per dispatch (default 10). |
| `PUSH_SEND_TIMEOUT_MS` | no | Per-request timeout (default 5000). |
| `PUSH_DISPATCH_DEADLINE_MS` | no | Broadcast request budget; unfinished sends are recorded `skipped` (default 15000). |
| `PUSH_MAX_BROADCAST_RECIPIENTS` | no | Hard audience cap (default 2000). |

Vercel needs **no** configuration for push. The browser only ever receives the
VAPID **public** key from `GET /api/push/public-key`.

Starting with exactly one VAPID key, or an invalid `VAPID_SUBJECT`, fails the
process at boot with an actionable message.

## API

Authenticated (approved accounts):

| Method | Path | Behaviour |
| --- | --- | --- |
| GET | `/api/push/public-key` | `{ configured, public_key }`; `configured=false` when no key pair. |
| GET | `/api/push/status` | `{ configured, enabled, subscription_count, updated_at }` for this account. |
| POST | `/api/push/subscribe` | Body `{ endpoint, p256dh, auth }` (from `PushSubscription.toJSON()`). Upserts; returns `{ subscription_id, reassigned }`. https endpoints only. |
| DELETE | `/api/push/unsubscribe` | Body `{ endpoint }`; ownership-checked, idempotent. |

Admin (ADMIN + AUTHORITY):

| Method | Path | Behaviour |
| --- | --- | --- |
| POST | `/api/admin/push/broadcast` | Body `{ title, message, url?, audience_type, batches?, roles?, user_ids? }`. `audience_type` is `all` / `batches` / `roles` (comma string or array) / `members`. Creates one in-app notification per recipient plus push attempts; returns `{ campaign_id, targeted, notifications_created, push }`. |
| GET | `/api/admin/push/deliveries` | `?campaign_id=&status=&limit=` → status totals + recent rows (user name, status, HTTP status, error code). No endpoints or keys. |
| GET | `/api/admin/push/campaigns` | Recent campaign ids with delivery counts. |

`url` must be a relative app path (`/notices`) or an `https://` URL.

## Delivery behaviour

- Dispatch runs **after** notification rows are inserted and never blocks or
  fails the business action (fire-and-forget for automatic events; broadcasts
  await up to `PUSH_DISPATCH_DEADLINE_MS` to return real counts).
- Only `approved` + active users with `is_active = 1` subscriptions receive
  pushes — deactivated/pending accounts go silent at delivery time.
- `404`/`410` from the push service marks the delivery `expired`, deactivates
  that subscription, and it will never be attempted again.
- Other errors are recorded `failed` (HTTP status + provider code); the
  subscription stays active. **v1 is best-effort** — there is no retry queue.
- Sensitive types (`registration_pending`, `payment_*`, `contribution_*`) send
  generic lock-screen copy; the full detail stays in the in-app notification.
- 90-second duplicate suppression from the central service is unchanged.

## Tests (local DB only)

```bash
cd backend
npm run push-test            # 46 checks: schema, subscribe, dispatch, 410/5xx, inbox url, unsubscribe
npm run push-broadcast-test  # 34 checks: auth, audiences, validation, delivery report, privacy
```

Both suites generate a throwaway VAPID pair in-process and **stub the push
transport** — nothing leaves the machine. They refuse a remote database
(`pgTestClient` guard) and delete exactly the fixtures they create.

## Rollback

1. Set `PUSH_ENABLED=0` in Render and redeploy — no pushes are sent; the app
   and notification inbox keep working.
2. Code rollback: the previous backend ignores the additive tables/columns, so
   reverting the deploy is safe. The schema is additive; dropping it is not
   required and is not part of any automatic step.
3. To stop browser subscriptions entirely, deactivate rows:
   `UPDATE push_subscriptions SET is_active = 0;` (history rows remain).

## Known limitations / Stage 4

- No `pushsubscriptionchange` re-subscribe handler yet (Chrome rotates rare).
- No member-side per-type preferences yet (Stage 6); enabling is all-or-nothing
  per device.
- Rate limiting is in-memory (single Node process), suitable for the current
  Render deployment.
- Service worker `push`/`notificationclick` handlers and the Profile/Admin UI
  are the next stage; until then nothing triggers `pushManager.subscribe()`.
