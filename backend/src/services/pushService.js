import * as webpush from 'web-push';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { getDeliverableSubscriptions, markSubscriptionInactive } from './pushSubscriptionService.js';
import { buildNotificationUrl } from './notificationUrlService.js';

/**
 * Web Push delivery (standards-based + VAPID via the `web-push` package).
 *
 * This is a DELIVERY CHANNEL behind the existing notification service — it
 * never creates notifications itself and never throws into a business action.
 * Each notification row maps to zero-or-more deliveries (one per device).
 *
 * Privacy: lock-screen previews must not reveal sensitive member data, so
 * payment/registration/contribution types use generic copy here even though
 * the in-app notification keeps the full detail.
 */

const SENSITIVE_OVERRIDES = {
  registration_pending: {
    title: 'New registration awaiting review',
    body: 'Open the app to review the new member.',
  },
  payment_pending: {
    title: 'Payment awaiting review',
    body: 'A payment submission needs verification. Open the app for details.',
  },
  payment_approved: {
    title: 'Payment approved',
    body: 'Your payment was approved. Open the app for details.',
  },
  payment_rejected: {
    title: 'Payment update',
    body: 'Your payment status changed. Open the app for details.',
  },
  contribution_setup: {
    title: 'Contribution setup',
    body: 'Your monthly contribution setup needs attention.',
  },
  contribution_updated: {
    title: 'Contribution updated',
    body: 'Your monthly contribution settings changed.',
  },
};

const INSERT_CHUNK = 200;

const clip = (v, max) => String(v ?? '').slice(0, max);

let vapidReady = false;
let vapidFailed = false;

function defaultTransport(subscription, payload) {
  return webpush.sendNotification(subscription, payload, {
    TTL: 86400,
    urgency: 'normal',
    timeout: env.push.sendTimeoutMs,
  });
}

let transport = defaultTransport;

/** Overridable transport (tests / future providers). Passing null restores web-push. */
export function setPushTransport(fn) {
  transport = typeof fn === 'function' ? fn : defaultTransport;
}

function ensureVapid() {
  if (vapidReady) return true;
  if (vapidFailed) return false;
  if (!env.push.enabled || !env.push.publicKey || !env.push.privateKey) return false;
  try {
    webpush.setVapidDetails(env.push.subject, env.push.publicKey, env.push.privateKey);
    vapidReady = true;
    return true;
  } catch (err) {
    vapidFailed = true;
    console.error('[push] VAPID configuration is invalid:', err.message);
    return false;
  }
}

/** True when a usable VAPID key pair is configured and push is not disabled. */
export function isPushConfigured() {
  return ensureVapid();
}

/** 409/410 from the push service means the browser subscription is gone. */
const isExpiredStatus = (code) => code === 404 || code === 410;

/** Lock-screen-safe payload for a notification row. */
export function buildPushPayload(n) {
  const override = SENSITIVE_OVERRIDES[n.type];
  const title = clip(override?.title || n.title || 'BSSAA', 150);
  const body = clip(override?.body || n.message || '', 500);
  const url = n.url || buildNotificationUrl({
    type: n.type,
    entityType: n.entityType ?? n.entity_type ?? null,
    entityId: n.entityId ?? n.entity_id ?? null,
  });
  return {
    title,
    body,
    url,
    tag: `bssaa-${n.notification_id ?? n.campaign_id ?? 'push'}`,
    type: n.type,
    notification_id: n.notification_id ?? null,
    campaign_id: n.campaign_id ?? null,
  };
}

function deliveryBase(n, sub, payload) {
  return {
    notification_id: n.notification_id ?? null,
    campaign_id: n.campaign_id ?? null,
    subscription_id: Number(sub.subscription_id),
    user_id: Number(sub.user_id),
    title: payload.title,
    body: payload.body,
    url: payload.url,
  };
}

async function sendJob(job, { deadlineHit = false } = {}) {
  const base = deliveryBase(job.n, job.s, job.payload);
  if (deadlineHit) return { ...base, status: 'skipped', http_status: null, error_code: 'dispatch_deadline' };
  try {
    await transport(
      { endpoint: job.s.endpoint, keys: { p256dh: job.s.p256dh, auth: job.s.auth } },
      JSON.stringify(job.payload)
    );
    return { ...base, status: 'sent', http_status: 201, error_code: null };
  } catch (err) {
    const code = Number(err?.statusCode) || null;
    if (isExpiredStatus(code)) {
      try { await markSubscriptionInactive(job.s.subscription_id); } catch (e) {
        console.error('[push] deactivate failed:', e.code || '', e.message);
      }
      return { ...base, status: 'expired', http_status: code, error_code: 'expired' };
    }
    return { ...base, status: 'failed', http_status: code, error_code: clip(err?.code || 'send_failed', 80) };
  }
}

/** Bounded-concurrency runner with an overall deadline (remaining jobs → skipped). */
async function runPool(items, limit, deadlineAt, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], { deadlineHit: Date.now() > deadlineAt });
    }
  };
  const lanes = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: lanes }, lane));
  return results;
}

async function recordDeliveries(results) {
  const rows = results.filter(Boolean);
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const chunk = rows.slice(i, i + INSERT_CHUNK);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const values = chunk.flatMap((r) => [
      r.notification_id, r.campaign_id, r.subscription_id, r.user_id,
      r.status, r.http_status, r.error_code, r.title, r.body, r.url,
    ]);
    await query(
      `INSERT INTO push_deliveries
         (notification_id, campaign_id, subscription_id, user_id, status, http_status, error_code, title, body, url)
       VALUES ${placeholders}
       ON CONFLICT (notification_id, subscription_id) DO NOTHING`,
      values
    );
  }
}

const EMPTY = { configured: false, sent: 0, failed: 0, expired: 0, skipped: 0 };

/**
 * Deliver push for already-inserted notification rows.
 * rows: [{ notification_id, recipient_id, type, title, message, url, campaign_id,
 *          entityType?, entityId? }]
 * Never throws. `deadlineMs` bounds how long a broadcast request may spend.
 */
export async function dispatchForNotifications(notifications, { deadlineMs } = {}) {
  try {
    const list = (notifications || []).filter((n) => n && n.recipient_id);
    if (!list.length) return { ...EMPTY, configured: isPushConfigured() };
    if (!isPushConfigured()) return { ...EMPTY };

    const userIds = [...new Set(list.map((n) => Number(n.recipient_id)))];
    const subs = await getDeliverableSubscriptions(userIds);
    if (!subs.length) return { configured: true, sent: 0, failed: 0, expired: 0, skipped: 0 };

    const byUser = new Map();
    for (const s of subs) {
      const key = Number(s.user_id);
      if (!byUser.has(key)) byUser.set(key, []);
      byUser.get(key).push(s);
    }

    const jobs = [];
    for (const n of list) {
      const payload = buildPushPayload(n);
      for (const s of byUser.get(Number(n.recipient_id)) || []) jobs.push({ n, s, payload });
    }
    if (!jobs.length) return { configured: true, sent: 0, failed: 0, expired: 0, skipped: 0 };

    if (env.push.dryRun) {
      return { configured: true, dry_run: true, sent: 0, failed: 0, expired: 0, skipped: jobs.length };
    }

    const deadlineAt = Date.now() + (deadlineMs ?? env.push.dispatchDeadlineMs);
    const results = await runPool(jobs, env.push.concurrency, deadlineAt, sendJob);
    await recordDeliveries(results);

    const stats = { configured: true, sent: 0, failed: 0, expired: 0, skipped: 0 };
    for (const r of results) {
      if (r?.status && stats[r.status] !== undefined) stats[r.status] += 1;
    }
    return stats;
  } catch (err) {
    console.error('[push] dispatch failed:', err.code || '', err.message);
    return { ...EMPTY };
  }
}
