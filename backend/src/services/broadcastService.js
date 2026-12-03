import crypto from 'node:crypto';
import { query } from '../db/pool.js';
import { env } from '../config/env.js';
import { badRequest } from '../utils/errors.js';
import { insertNotificationRows, NOTIFICATION_TYPES } from './notificationService.js';
import { dispatchForNotifications } from './pushService.js';

/**
 * Admin push broadcast (ADMIN + AUTHORITY, see adminPushRoutes).
 *
 * A broadcast is ONE in-app notification per recipient (type
 * 'admin_broadcast', grouped by campaign_id) plus a push delivery attempt for
 * each of that recipient's active devices. In-app creation never depends on
 * push being configured — if VAPID is unset the admin still gets the normal
 * notification, only delivery is skipped.
 */

export const AUDIENCE_TYPES = ['all', 'batches', 'roles', 'members'];
export const BROADCAST_ROLES = ['MEMBER', 'ADMIN', 'AUTHORITY'];
export const DELIVERY_STATUSES = ['sent', 'failed', 'expired', 'skipped'];

const COMMUNITY_SQL = `u.status = 'approved' AND u.is_active = 1
  AND r.role_name IN ('MEMBER','ADMIN','AUTHORITY')`;

/** Resolve recipient ids for the requested audience (approved + active only). */
export async function resolveAudience(audience) {
  const type = audience?.audience_type || 'all';

  if (type === 'all') {
    const rows = await query(
      `SELECT DISTINCT u.user_id FROM users u JOIN roles r ON r.role_id = u.role_id WHERE ${COMMUNITY_SQL}`,
      []
    );
    return rows.map((r) => Number(r.user_id));
  }

  if (type === 'batches') {
    const batches = (audience.batches || []).map(Number).filter((n) => Number.isInteger(n));
    if (!batches.length) throw badRequest('Select at least one SSC batch');
    const rows = await query(
      `SELECT DISTINCT u.user_id
         FROM users u
         JOIN roles r ON r.role_id = u.role_id
         JOIN profiles p ON p.user_id = u.user_id
        WHERE ${COMMUNITY_SQL} AND p.ssc_batch = ANY(?::int[])`,
      [batches]
    );
    return rows.map((r) => Number(r.user_id));
  }

  if (type === 'roles') {
    const roles = (audience.roles || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
    if (!roles.length) throw badRequest('Select at least one role');
    const invalid = roles.filter((r) => !BROADCAST_ROLES.includes(r));
    if (invalid.length) throw badRequest(`Unsupported role(s): ${invalid.join(', ')}`);
    const rows = await query(
      `SELECT DISTINCT u.user_id
         FROM users u JOIN roles r ON r.role_id = u.role_id
        WHERE ${COMMUNITY_SQL} AND r.role_name = ANY(?::text[])`,
      [roles]
    );
    return rows.map((r) => Number(r.user_id));
  }

  if (type === 'members') {
    const ids = [...new Set((audience.user_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) throw badRequest('Select at least one member');
    const rows = await query(
      `SELECT DISTINCT u.user_id
         FROM users u JOIN roles r ON r.role_id = u.role_id
        WHERE ${COMMUNITY_SQL} AND u.user_id = ANY(?::bigint[])`,
      [ids]
    );
    return rows.map((r) => Number(r.user_id));
  }

  throw badRequest('audience_type must be one of: all, batches, roles, members');
}

/**
 * Create the broadcast. Awaits delivery up to the configured dispatch deadline
 * so the admin gets real counts; anything unfinished is recorded 'skipped'.
 */
export async function createBroadcast(actor, { title, message, url = null, audience }) {
  const recipients = await resolveAudience(audience);

  if (recipients.length > env.push.maxBroadcastRecipients) {
    throw badRequest(
      `This audience has ${recipients.length} members; the per-broadcast limit is ` +
      `${env.push.maxBroadcastRecipients}. Narrow the audience (batch, role or members).`
    );
  }

  const campaignId = crypto.randomUUID();
  if (!recipients.length) {
    return { campaign_id: campaignId, targeted: 0, notifications_created: 0, push: { configured: false, sent: 0, failed: 0, expired: 0, skipped: 0 } };
  }

  const inserted = await insertNotificationRows(
    recipients.map((recipientId) => ({
      recipientId,
      title,
      message,
      type: NOTIFICATION_TYPES.ADMIN_BROADCAST,
      entityType: null,
      entityId: null,
      actorId: actor?.user_id ?? null,
      url: url || '/notifications',
      campaignId,
    }))
  );

  const push = await dispatchForNotifications(
    inserted.map((row) => ({
      notification_id: row.notification_id,
      recipient_id: row.recipient_id,
      type: NOTIFICATION_TYPES.ADMIN_BROADCAST,
      title,
      message,
      url: url || '/notifications',
      campaign_id: campaignId,
    }))
  );

  return {
    campaign_id: campaignId,
    targeted: recipients.length,
    notifications_created: inserted.length,
    push,
  };
}

const STATUS_SET = new Set(DELIVERY_STATUSES);

/** Aggregate + recent delivery audit rows. Never exposes endpoints or keys. */
export async function getDeliveryReport({ limit = 50, campaignId = null, status = null } = {}) {
  const where = [];
  const params = [];
  if (campaignId) { where.push('d.campaign_id = ?'); params.push(campaignId); }
  if (status) {
    if (!STATUS_SET.has(status)) throw badRequest(`status must be one of: ${DELIVERY_STATUSES.join(', ')}`);
    where.push('d.status = ?');
    params.push(status);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const totalsRows = await query(
    `SELECT d.status, COUNT(*)::int AS n
       FROM push_deliveries d ${whereSql}
      GROUP BY d.status`,
    params
  );
  const totals = { sent: 0, failed: 0, expired: 0, skipped: 0 };
  for (const row of totalsRows) {
    if (totals[row.status] !== undefined) totals[row.status] = Number(row.n);
  }

  const recent = await query(
    `SELECT d.delivery_id, d.campaign_id, d.notification_id, d.user_id,
            u.first_name, u.last_name,
            d.status, d.http_status, d.error_code, d.title, d.url, d.created_at
       FROM push_deliveries d
       LEFT JOIN users u ON u.user_id = d.user_id
       ${whereSql}
      ORDER BY d.delivery_id DESC
      LIMIT ?`,
    [...params, Math.min(Math.max(Number(limit) || 50, 1), 200)]
  );

  return { totals, recent };
}

/** Distinct campaign ids recently seen (admin UI convenience; newest first). */
export async function listRecentCampaigns(limit = 10) {
  return query(
    `SELECT campaign_id, COUNT(*)::int AS deliveries,
            MIN(created_at) AS started_at, MAX(created_at) AS last_at
       FROM push_deliveries
      WHERE campaign_id IS NOT NULL
      GROUP BY campaign_id
      ORDER BY MAX(created_at) DESC
      LIMIT ?`,
    [Math.min(Math.max(Number(limit) || 10, 1), 50)]
  );
}
