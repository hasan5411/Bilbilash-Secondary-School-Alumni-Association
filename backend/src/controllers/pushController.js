import { asyncHandler } from '../middleware/errorHandler.js';
import { env } from '../config/env.js';
import { badRequest } from '../utils/errors.js';
import { isPushConfigured } from '../services/pushService.js';
import {
  saveSubscription, deactivateSubscription, countActiveForUser,
} from '../services/pushSubscriptionService.js';

/** GET /api/push/public-key — VAPID public key + whether push is usable. */
export const publicKey = asyncHandler(async (_req, res) => {
  res.json({
    success: true,
    data: {
      configured: isPushConfigured(),
      public_key: env.push.publicKey || null,
    },
  });
});

/** GET /api/push/status — this account's device subscriptions. */
export const status = asyncHandler(async (req, res) => {
  const { active, latest } = await countActiveForUser(req.user.user_id);
  res.json({
    success: true,
    data: {
      configured: isPushConfigured(),
      enabled: env.push.enabled,
      subscription_count: active,
      updated_at: latest,
    },
  });
});

/** POST /api/push/subscribe — upsert this browser's PushSubscription. */
export const subscribe = asyncHandler(async (req, res) => {
  const { subscriptionId, reassigned } = await saveSubscription(req.user.user_id, req.body, {
    userAgent: req.headers['user-agent'] || null,
  });
  res.status(201).json({
    success: true,
    message: 'Push notifications enabled on this device.',
    data: { subscription_id: subscriptionId, reassigned },
  });
});

/** DELETE /api/push/unsubscribe — deactivate this browser's subscription. */
export const unsubscribe = asyncHandler(async (req, res) => {
  const endpoint = String(req.body?.endpoint ?? '').trim();
  if (!endpoint) throw badRequest('endpoint is required');
  const deactivated = await deactivateSubscription(req.user.user_id, endpoint);
  res.json({
    success: true,
    message: 'Push notifications disabled on this device.',
    data: { deactivated },
  });
});
