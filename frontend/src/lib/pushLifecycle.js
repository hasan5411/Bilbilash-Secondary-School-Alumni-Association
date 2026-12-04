/**
 * Push subscription lifecycle: service-worker reuse, subscription reuse,
 * backend sync and the gesture-driven permission flow.
 *
 * Every browser dependency is resolved lazily from an injected `env`, so this
 * module has no import-time side effects and can run under Node tests.
 *
 * The backend stays the ownership authority: the JWT identifies the account,
 * this module never sends a user id, and the subscribe endpoint upserts by
 * endpoint hash and reassigns the device when a different account logs in.
 */

export const SW_URL = '/sw.js';
export const SYNC_THROTTLE_MS = 15_000;

const RETRY_DELAY_MS = 400;
const REGISTER_TIMEOUT_MS = 8_000;

function resolveEnv(env = {}) {
  const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
  const nav = env.navigator ?? win?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const Notif = env.Notification ?? win?.Notification ?? (typeof Notification !== 'undefined' ? Notification : undefined);
  return {
    win,
    nav,
    Notif,
    api: env.api,
    logger: env.logger ?? (typeof console !== 'undefined' ? console : undefined),
    now: env.now ?? Date.now,
  };
}

export function isPushSupported(env = {}) {
  const { win, nav, Notif } = resolveEnv(env);
  return Boolean(
    win && 'PushManager' in win
    && nav && 'serviceWorker' in nav && typeof nav.serviceWorker?.register === 'function'
    && Notif && typeof Notif.permission === 'string' && typeof Notif.requestPermission === 'function',
  );
}

/** Current Notification.permission, or 'unsupported'. Never throws. */
export function getPermission(env = {}) {
  const { win, nav, Notif } = resolveEnv(env);
  if (!win || !nav || !Notif || typeof Notif.permission !== 'string') return 'unsupported';
  return ['granted', 'denied', 'default'].includes(Notif.permission) ? Notif.permission : 'default';
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function withTimeout(promise, ms, fallback) {
  if (!ms || ms <= 0) return promise;
  return Promise.race([
    promise,
    new Promise((resolve) => { setTimeout(() => resolve(fallback), ms); }),
  ]);
}

/**
 * Reuse the page's existing service-worker registration; register only when
 * none exists (main.jsx already registers in production, so this is normally
 * a no-op). Never registers the scope twice.
 */
export async function ensureServiceWorkerRegistration(env = {}) {
  const { nav, logger } = resolveEnv(env);
  const sw = nav?.serviceWorker;
  if (!sw) return { registration: null, reason: 'unsupported' };

  let registration = null;
  try {
    registration = (await sw.getRegistration()) || null;
  } catch {
    registration = null;
  }

  if (!registration) {
    try {
      registration = (await sw.register(SW_URL, { updateViaCache: 'none' })) || null;
    } catch (err) {
      logger?.warn?.('[push] service worker registration failed:', err?.message || err);
      return { registration: null, reason: 'register-failed' };
    }
  }
  if (!registration) return { registration: null, reason: 'register-failed' };

  if (!registration.active && typeof sw.ready?.then === 'function') {
    registration = await withTimeout(sw.ready, REGISTER_TIMEOUT_MS, registration) || registration;
  }
  return { registration, reason: null };
}

export async function readSubscription(registration) {
  try {
    return (await registration?.pushManager?.getSubscription?.()) || null;
  } catch {
    return null;
  }
}

/** Flat payload the API expects: { endpoint, p256dh, auth }. */
export function flattenSubscription(subscription) {
  const json = typeof subscription?.toJSON === 'function' ? subscription.toJSON() : {};
  const keys = json.keys || subscription?.keys || {};
  return {
    endpoint: json.endpoint || subscription?.endpoint || '',
    p256dh: keys.p256dh || '',
    auth: keys.auth || '',
  };
}

/** VAPID public key is URL-safe base64; PushManager needs raw bytes. */
export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

export async function fetchVapidKey(api) {
  const res = await api.get('/api/push/public-key');
  const data = res?.data || {};
  if (!data.configured || !data.public_key) return { configured: false, key: null };
  return { configured: true, key: data.public_key };
}

/**
 * Idempotent: returns the registration's existing subscription whenever one
 * exists, so re-running the flow can never create a duplicate endpoint.
 */
export async function subscribeIfNeeded(registration, publicKey) {
  const existing = await readSubscription(registration);
  if (existing) return { subscription: existing, created: false };
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });
  return { subscription, created: true };
}

function isRetryable(err) {
  const status = err?.status;
  if (typeof status === 'number') return status === 429 || status >= 500;
  return true; // network/timeout
}

async function postSubscription(api, subscription, attempts) {
  const payload = flattenSubscription(subscription);
  if (!payload.endpoint || !payload.p256dh || !payload.auth) {
    const err = new Error('Incomplete push subscription');
    err.code = 'incomplete-subscription';
    throw err;
  }
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await api.post('/api/push/subscribe', payload);
    } catch (err) {
      lastError = err;
      const last = attempt === attempts - 1;
      if (last || !isRetryable(err)) break;
      await sleep(RETRY_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

// Per-account single-flight + throttle. A shared single promise would let a
// second account's sync piggyback on the first account's request; a shared
// throttle would starve the newly logged-in account on the same device.
const syncState = new Map();

export function resetPushSyncState() {
  syncState.clear();
}

function stateFor(userId) {
  let entry = syncState.get(userId);
  if (!entry) {
    entry = { inFlight: null, lastAttempt: 0 };
    syncState.set(userId, entry);
  }
  if (syncState.size > 20) {
    for (const [key, value] of syncState) {
      if (key === userId || value.inFlight) continue;
      syncState.delete(key);
      if (syncState.size <= 20) break;
    }
  }
  return entry;
}

async function performSync(env, { force, attempts }) {
  const { api, logger, now } = resolveEnv(env);
  if (!isPushSupported(env)) return { ok: false, reason: 'unsupported' };
  if (getPermission(env) !== 'granted') return { ok: false, reason: 'permission' };
  if (!api) return { ok: false, reason: 'no-api' };

  const userId = env?.userId != null ? String(env.userId) : 'anonymous';
  const entry = stateFor(userId);
  if (entry.inFlight) return entry.inFlight;
  if (!force && now() - entry.lastAttempt < SYNC_THROTTLE_MS) {
    return { ok: false, reason: 'throttled' };
  }
  entry.lastAttempt = now();

  entry.inFlight = (async () => {
    try {
      const { registration, reason } = await ensureServiceWorkerRegistration(env);
      if (!registration) return { ok: false, reason: reason || 'no-registration' };

      const vapid = await fetchVapidKey(api);
      if (!vapid.configured) return { ok: false, reason: 'not-configured' };

      let subscription;
      let created = false;
      try {
        const result = await subscribeIfNeeded(registration, vapid.key);
        subscription = result.subscription;
        created = result.created;
      } catch (err) {
        logger?.warn?.('[push] could not create a subscription:', err?.message || err);
        return { ok: false, reason: 'subscribe-failed', error: err };
      }

      // Failure here keeps the browser subscription intact (never unsubscribed)
      // so a later sync can repair the backend with no new permission prompt.
      await postSubscription(api, subscription, attempts);
      return { ok: true, created, endpoint: flattenSubscription(subscription).endpoint };
    } catch (err) {
      logger?.warn?.('[push] backend sync failed:', err?.message || err);
      return { ok: false, reason: 'sync-failed', error: err };
    } finally {
      entry.inFlight = null;
    }
  })();

  return entry.inFlight;
}

/**
 * Silent recovery for an already-granted permission (e.g. granted through
 * Android/browser settings). Never calls requestPermission and never throws.
 * Bounded to two backend attempts per invocation.
 */
export async function silentSync(env = {}, { force = false, attempts = 2 } = {}) {
  try {
    return await performSync(env, { force, attempts });
  } catch (err) {
    return { ok: false, reason: 'unexpected', error: err };
  }
}

/**
 * The only in-app activation path. `Notification.requestPermission()` is the
 * first await so it stays inside the user's click gesture.
 */
export async function enablePushFromGesture(env = {}) {
  const { Notif, api, logger } = resolveEnv(env);
  if (!isPushSupported(env)) return { ok: false, status: 'unsupported' };
  if (!api) return { ok: false, status: 'no-api' };

  let permission;
  try {
    permission = Notif.permission === 'granted'
      ? 'granted'
      : await Notif.requestPermission();
  } catch (err) {
    logger?.warn?.('[push] permission request failed:', err?.message || err);
    return { ok: false, status: 'not-granted', permission: 'default' };
  }
  if (permission !== 'granted') return { ok: false, status: 'not-granted', permission };

  const result = await silentSync(env, { force: true, attempts: 3 });
  if (result.ok) return { ...result, status: 'enabled', permission: 'granted' };
  return {
    ok: false,
    status: result.reason || 'sync-failed',
    permission: 'granted',
    error: result.error,
  };
}
