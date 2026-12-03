import crypto from 'node:crypto';
import { query, queryOne } from '../db/pool.js';
import { badRequest } from '../utils/errors.js';

/**
 * Push subscription storage.
 *
 * Identity is sha256(endpoint): the same browser endpoint always maps to one
 * row, so re-subscribing upserts (and transfers ownership when a different
 * account logs in on the same device). Rows are DEACTIVATED, never deleted, so
 * delivery history keeps its FK; the push service's 404/410 response is the
 * authoritative "expired" signal.
 */

const ENDPOINT_MAX = 1000;
const KEY_RE = /^[A-Za-z0-9_-]+={0,2}$/;

export function hashEndpoint(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint)).digest('hex');
}

/** Normalizes+validates a browser PushSubscription JSON. Throws 400. */
export function normalizeSubscriptionInput(body) {
  const endpoint = String(body?.endpoint ?? '').trim();
  const p256dh = String(body?.p256dh ?? '').trim();
  const auth = String(body?.auth ?? '').trim();

  if (!endpoint || endpoint.length > ENDPOINT_MAX) throw badRequest('endpoint is required (max 1000 characters)');
  let url;
  try { url = new URL(endpoint); } catch { throw badRequest('endpoint must be a valid URL'); }
  if (url.protocol !== 'https:') throw badRequest('endpoint must use https');

  if (!p256dh || p256dh.length > 255 || !KEY_RE.test(p256dh)) throw badRequest('p256dh is not a valid push key');
  if (!auth || auth.length > 255 || !KEY_RE.test(auth)) throw badRequest('auth is not a valid push key');

  return { endpoint, p256dh, auth };
}

/**
 * Insert or refresh the subscription, returning { subscriptionId, reassigned }.
 * `reassigned` means the endpoint previously belonged to another user (device
 * switched accounts) — the old owner stops receiving on it immediately.
 */
export async function saveSubscription(userId, input, { userAgent = null } = {}) {
  const { endpoint, p256dh, auth } = normalizeSubscriptionInput(input);
  const endpointHash = hashEndpoint(endpoint);
  const agent = userAgent ? String(userAgent).slice(0, 255) : null;

  const existing = await queryOne(
    'SELECT subscription_id, user_id FROM push_subscriptions WHERE endpoint_hash = ? LIMIT 1',
    [endpointHash]
  );

  if (existing) {
    await query(
      `UPDATE push_subscriptions
          SET user_id = ?, endpoint = ?, p256dh = ?, auth = ?, user_agent = ?,
              is_active = 1, last_seen_at = CURRENT_TIMESTAMP
        WHERE subscription_id = ?`,
      [Number(userId), endpoint, p256dh, auth, agent, Number(existing.subscription_id)]
    );
    return { subscriptionId: Number(existing.subscription_id), reassigned: Number(existing.user_id) !== Number(userId) };
  }

  try {
    const res = await query(
      `INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, user_agent, is_active, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
       RETURNING subscription_id`,
      [Number(userId), endpoint, endpointHash, p256dh, auth, agent]
    );
    return { subscriptionId: Number(res.insertId), reassigned: false };
  } catch (err) {
    // Two concurrent subscribes for the same endpoint: the UNIQUE(hash) row
    // won the race — refresh it instead of failing the request.
    if (err.code === '23505') {
      const row = await queryOne(
        'SELECT subscription_id, user_id FROM push_subscriptions WHERE endpoint_hash = ? LIMIT 1',
        [endpointHash]
      );
      if (row) {
        await query(
          `UPDATE push_subscriptions
              SET user_id = ?, endpoint = ?, p256dh = ?, auth = ?, user_agent = ?,
                  is_active = 1, last_seen_at = CURRENT_TIMESTAMP
            WHERE subscription_id = ?`,
          [Number(userId), endpoint, p256dh, auth, agent, Number(row.subscription_id)]
        );
        return { subscriptionId: Number(row.subscription_id), reassigned: Number(row.user_id) !== Number(userId) };
      }
    }
    throw err;
  }
}

/** Deactivate only when the endpoint is owned by this user. Idempotent. */
export async function deactivateSubscription(userId, endpoint) {
  const res = await query(
    'UPDATE push_subscriptions SET is_active = 0 WHERE endpoint_hash = ? AND user_id = ? AND is_active = 1',
    [hashEndpoint(endpoint), Number(userId)]
  );
  return res.affectedRows > 0;
}

export async function countActiveForUser(userId) {
  const row = await queryOne(
    `SELECT COUNT(*)::int AS active, MAX(updated_at) AS latest
       FROM push_subscriptions WHERE user_id = ? AND is_active = 1`,
    [Number(userId)]
  );
  return { active: Number(row?.active || 0), latest: row?.latest || null };
}

/**
 * Active subscriptions for approved, active users only — the delivery-time
 * gate that keeps pending/deactivated accounts silent even if they subscribed
 * while their status was different.
 */
export async function getDeliverableSubscriptions(userIds) {
  const ids = [...new Set((userIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return [];
  return query(
    `SELECT s.subscription_id, s.user_id, s.endpoint, s.p256dh, s.auth
       FROM push_subscriptions s
       JOIN users u ON u.user_id = s.user_id
      WHERE s.is_active = 1 AND u.status = 'approved' AND u.is_active = 1
        AND s.user_id = ANY(?::bigint[])`,
    [ids]
  );
}

export async function markSubscriptionInactive(subscriptionId) {
  await query('UPDATE push_subscriptions SET is_active = 0 WHERE subscription_id = ?', [Number(subscriptionId)]);
}
