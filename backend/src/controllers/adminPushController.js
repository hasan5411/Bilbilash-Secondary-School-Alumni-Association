import { asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../utils/validate.js';
import { badRequest } from '../utils/errors.js';
import {
  createBroadcast, getDeliveryReport, listRecentCampaigns,
  AUDIENCE_TYPES,
} from '../services/broadcastService.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Relative app route or absolute https URL — never javascript:/data: etc. */
function isSafeDestination(url) {
  return /^\/[^/]/.test(url) || /^https:\/\//i.test(url);
}

function parseRoles(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map((r) => String(r).trim().toUpperCase()).filter(Boolean);
}

/** POST /api/admin/push/broadcast — one in-app notification + push per member. */
export const broadcast = asyncHandler(async (req, res) => {
  const data = validate(req.body, {
    title: { type: 'string', required: true, max: 150 },
    message: { type: 'string', required: true, max: 500 },
    url: { type: 'string', max: 500 },
    audience_type: { type: 'enum', values: AUDIENCE_TYPES, required: true },
    batches: { type: 'intArray', min: 1960, max: 2100 },
    user_ids: { type: 'intArray', min: 1 },
  });

  if (data.url && !isSafeDestination(data.url)) {
    throw badRequest('url must be a relative app path starting with / or an https:// URL');
  }

  const result = await createBroadcast(req.user, {
    title: data.title,
    message: data.message,
    url: data.url ?? null,
    audience: {
      audience_type: data.audience_type,
      batches: data.batches ?? [],
      roles: parseRoles(req.body?.roles),
      user_ids: data.user_ids ?? [],
    },
  });

  res.status(201).json({ success: true, message: 'Broadcast created.', data: result });
});

/** GET /api/admin/push/deliveries — totals + recent delivery audit. */
export const deliveries = asyncHandler(async (req, res) => {
  const campaignId = req.query.campaign_id ? String(req.query.campaign_id) : null;
  if (campaignId && !UUID_RE.test(campaignId)) throw badRequest('Invalid campaign_id');
  const status = req.query.status ? String(req.query.status) : null;
  const limit = Number(req.query.limit) || 50;

  const report = await getDeliveryReport({ limit, campaignId, status });
  res.json({ success: true, data: report });
});

/** GET /api/admin/push/campaigns — recent broadcast campaign ids. */
export const campaigns = asyncHandler(async (req, res) => {
  const limit = Number(req.query.limit) || 10;
  res.json({ success: true, data: { campaigns: await listRecentCampaigns(limit) } });
});
