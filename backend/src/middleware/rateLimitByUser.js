import { ApiError } from '../utils/errors.js';

/**
 * Dependency-free per-USER rate limiter (in-memory, single Node process).
 *
 * Used for authenticated push endpoints: subscriptions are cheap but can be
 * spammed, and a broadcast fans out to the community, so both need a brake.
 * State is per process — a restart clears it; the limits are generous enough
 * that legitimate use never hits them.
 *
 * Disable with PUSH_RATE_LIMIT=0 (tests / local experiments only).
 */
const buckets = new Map();
const MAX_KEYS = 50000;

export function rateLimitByUser({ name, limit, windowMs }) {
  return (req, _res, next) => {
    if (process.env.PUSH_RATE_LIMIT === '0') return next();

    const subject = req.user?.user_id ?? req.ip ?? 'unknown';
    const key = `${name}|${subject}`;
    const now = Date.now();
    const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);

    if (hits.length >= limit) {
      const waitSec = Math.ceil((windowMs - (now - hits[0])) / 1000);
      _res.set('Retry-After', String(Math.max(waitSec, 1)));
      return next(new ApiError(429, 'Too many requests. Please try again later.'));
    }

    hits.push(now);
    buckets.set(key, hits);
    if (buckets.size > MAX_KEYS) buckets.delete(buckets.keys().next().value);
    return next();
  };
}

export default rateLimitByUser;
