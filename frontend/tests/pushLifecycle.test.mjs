import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  SW_URL,
  SYNC_THROTTLE_MS,
  enablePushFromGesture,
  ensureServiceWorkerRegistration,
  fetchVapidKey,
  flattenSubscription,
  getPermission,
  isPushSupported,
  resetPushSyncState,
  silentSync,
  subscribeIfNeeded,
  urlBase64ToUint8Array,
} from '../src/lib/pushLifecycle.js';

const VAPID_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123';

const logger = { warn() {}, error() {} };

function makeSubscription({ endpoint = ENDPOINT, keys = { p256dh: 'BNcAbcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', auth: 'auth-key-123' } } = {}) {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys }),
    unsubscribe: async () => {},
  };
}

function makeApi({ configured = true, publicKey = VAPID_KEY, post } = {}) {
  const calls = [];
  return {
    calls,
    get: async (path) => {
      calls.push(['GET', path]);
      if (path === '/api/push/public-key') {
        return { success: true, data: { configured, public_key: configured ? publicKey : null } };
      }
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path, body) => {
      calls.push(['POST', path, body]);
      if (post) return post(path, body);
      return { success: true, message: 'ok', data: { subscription_id: 1 } };
    },
  };
}

function makeEnv({
  permission = 'granted',
  permissionResult = 'granted',
  requestThrows = false,
  existing = null,
  hasRegistration = true,
  registerThrows = false,
  subscribeThrows = false,
  active = true,
  api = makeApi(),
  userId = 7,
} = {}) {
  const calls = [];
  const state = { subscription: existing, unsubscribed: false };
  const Notification = {
    permission,
    requestPermission: async () => {
      calls.push('requestPermission');
      if (requestThrows) throw new Error('permission failure');
      Notification.permission = permissionResult;
      return permissionResult;
    },
  };
  const registration = {
    active: active ? {} : null,
    installing: active ? null : { state: 'installing' },
    pushManager: {
      getSubscription: async () => {
        calls.push('getSubscription');
        return state.subscription;
      },
      subscribe: async (options) => {
        calls.push(['subscribe', options]);
        if (subscribeThrows) throw new Error('push service unavailable');
        state.subscription = makeSubscription();
        state.subscription.unsubscribe = async () => { state.unsubscribed = true; };
        return state.subscription;
      },
    },
  };
  const serviceWorker = {
    getRegistration: async () => {
      calls.push('getRegistration');
      return hasRegistration ? registration : null;
    },
    register: async (url, options) => {
      calls.push(['register', url, options]);
      if (registerThrows) throw new Error('sw failed');
      return registration;
    },
    ready: Promise.resolve(registration),
  };
  const navigator = { serviceWorker };
  const window = { PushManager: function PushManager() {}, navigator, Notification };
  return {
    env: { window, navigator, Notification, api, userId, logger },
    calls,
    state,
    registration,
    api,
  };
}

const permissionsAsked = (calls) => calls.filter((c) => c === 'requestPermission').length;
const postCalls = (api) => api.calls.filter((c) => c[0] === 'POST');

beforeEach(() => { resetPushSyncState(); });

/* ── Capability + helpers ─────────────────────────────────────────────── */

test('supports capability detection and never claims push without PushManager', () => {
  const { env } = makeEnv();
  assert.equal(isPushSupported(env), true);
  assert.equal(isPushSupported({ window: {}, navigator: {}, Notification: {} }), false);
  assert.equal(isPushSupported({}), false);
});

test('permission is unsupported outside a push-capable browser', () => {
  assert.equal(getPermission({}), 'unsupported');
  assert.equal(getPermission({ navigator: {}, Notification: { permission: 'granted' } }), 'unsupported');
});

test('VAPID key decoding produces raw bytes', () => {
  const bytes = urlBase64ToUint8Array(VAPID_KEY);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length > 0, true);
});

test('flattenSubscription supports toJSON and plain-object fallbacks', () => {
  assert.deepEqual(flattenSubscription(makeSubscription()), {
    endpoint: ENDPOINT,
    p256dh: 'BNcAbcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
    auth: 'auth-key-123',
  });
  assert.deepEqual(
    flattenSubscription({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }),
    { endpoint: ENDPOINT, p256dh: 'p', auth: 'a' },
  );
  assert.deepEqual(flattenSubscription(null), { endpoint: '', p256dh: '', auth: '' });
});

test('service worker registration is reused when one already exists', async () => {
  const { env, calls, registration } = makeEnv();
  const result = await ensureServiceWorkerRegistration(env);
  assert.equal(result.registration, registration);
  assert.equal(calls.includes('getRegistration'), true);
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'register'), false);
});

test('service worker is registered only when missing', async () => {
  const { env, calls } = makeEnv({ hasRegistration: false });
  const result = await ensureServiceWorkerRegistration(env);
  assert.equal(result.registration !== null, true);
  const registers = calls.filter((c) => Array.isArray(c) && c[0] === 'register');
  assert.equal(registers.length, 1);
  assert.equal(registers[0][1], SW_URL);
  assert.deepEqual(registers[0][2], { updateViaCache: 'none' });
});

test('registration failure is reported, not thrown', async () => {
  const { env } = makeEnv({ hasRegistration: false, registerThrows: true });
  const result = await ensureServiceWorkerRegistration(env);
  assert.equal(result.registration, null);
  assert.equal(result.reason, 'register-failed');
});

test('subscribeIfNeeded reuses an existing subscription (no duplicates)', async () => {
  const existing = makeSubscription();
  const { env, calls } = makeEnv({ existing });
  const { registration } = await ensureServiceWorkerRegistration(env);
  const result = await subscribeIfNeeded(registration, VAPID_KEY);
  assert.equal(result.subscription, existing);
  assert.equal(result.created, false);
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
});

test('subscribeIfNeeded creates once with userVisibleOnly + server key', async () => {
  const { env, calls } = makeEnv({ existing: null });
  const { registration } = await ensureServiceWorkerRegistration(env);
  const result = await subscribeIfNeeded(registration, VAPID_KEY);
  assert.equal(result.created, true);
  const subscribes = calls.filter((c) => Array.isArray(c) && c[0] === 'subscribe');
  assert.equal(subscribes.length, 1);
  assert.equal(subscribes[0][1].userVisibleOnly, true);
  assert.ok(subscribes[0][1].applicationServerKey instanceof Uint8Array);
});

test('fetchVapidKey distinguishes configured from unconfigured servers', async () => {
  assert.equal((await fetchVapidKey(makeApi())).configured, true);
  assert.equal((await fetchVapidKey(makeApi({ configured: false }))).configured, false);
});

/* ── Enable flow (gesture only) ───────────────────────────────────────── */

test('enable: permission request is the first action in the click gesture', async () => {
  const api = makeApi();
  const { env, calls, state } = makeEnv({ permission: 'default', permissionResult: 'granted', api });
  const result = await enablePushFromGesture(env);
  assert.equal(calls[0], 'requestPermission');
  assert.equal(permissionsAsked(calls), 1);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'enabled');
  assert.equal(postCalls(api).length, 1);
  assert.equal(state.subscription !== null, true);
});

test('enable: success is only reported after the backend accepts the subscription', async () => {
  const api = makeApi({ post: async () => { throw Object.assign(new Error('nope'), { status: 401 }); } });
  const { env, state } = makeEnv({ permission: 'default', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'sync-failed');
  assert.equal(result.permission, 'granted');
  assert.equal(state.unsubscribed, false, 'subscription must be kept for a later retry');
});

test('enable: a dismissed browser prompt (still default) performs no network work', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'default', permissionResult: 'default', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-granted');
  assert.equal(result.permission, 'default');
  assert.equal(api.calls.length, 0);
  assert.equal(calls.includes('getRegistration'), false);
});

test('enable: a denied prompt reports denied and performs no network work', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'default', permissionResult: 'denied', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.status, 'not-granted');
  assert.equal(result.permission, 'denied');
  assert.equal(api.calls.length, 0);
});

test('enable: requestPermission throwing is handled gracefully', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'default', requestThrows: true, api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-granted');
  assert.equal(result.permission, 'default');
  assert.equal(api.calls.length, 0);
  assert.equal(permissionsAsked(calls), 1);
});

test('enable: reuses an existing subscription instead of creating a second one', async () => {
  const existing = makeSubscription();
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'default', existing, api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, true);
  assert.equal(result.created, false);
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
  assert.equal(postCalls(api).length, 1);
});

test('enable: creates the subscription when none exists and syncs flat keys', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'default', existing: null, api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(calls.filter((c) => Array.isArray(c) && c[0] === 'subscribe').length, 1);
  const body = postCalls(api)[0][2];
  assert.deepEqual(Object.keys(body).sort(), ['auth', 'endpoint', 'p256dh']);
  assert.equal(body.endpoint, ENDPOINT);
});

test('enable: retries a transient 5xx a bounded three times', async () => {
  let attempts = 0;
  const api = makeApi({
    post: async () => {
      attempts += 1;
      throw Object.assign(new Error('server down'), { status: 503 });
    },
  });
  const { env } = makeEnv({ permission: 'default', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(attempts, 3);
  assert.equal(postCalls(api).length, 3);
});

test('enable: does not retry a rejected request (400)', async () => {
  let attempts = 0;
  const api = makeApi({
    post: async () => {
      attempts += 1;
      throw Object.assign(new Error('bad request'), { status: 400 });
    },
  });
  const { env } = makeEnv({ permission: 'default', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(attempts, 1);
});

test('enable: unconfigured server never creates a subscription', async () => {
  const api = makeApi({ configured: false });
  const { env, calls } = makeEnv({ permission: 'default', api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-configured');
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
  assert.equal(postCalls(api).length, 0);
});

test('enable: incomplete subscription data cannot report false success', async () => {
  const broken = makeSubscription({ keys: {} });
  const api = makeApi();
  const { env } = makeEnv({ permission: 'default', existing: broken, api });
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'sync-failed');
  assert.equal(postCalls(api).length, 0);
});

test('enable: unsupported browser asks for nothing', async () => {
  const api = makeApi();
  const env = { window: {}, navigator: {}, Notification: { permission: 'default', requestPermission() {} }, api, logger };
  const result = await enablePushFromGesture(env);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'unsupported');
  assert.equal(api.calls.length, 0);
});

/* ── Silent sync (recovery, no UI, no prompt) ─────────────────────────── */

test('silent: default permission does nothing and never asks', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'default', api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'permission');
  assert.equal(api.calls.length, 0);
  assert.equal(permissionsAsked(calls), 0);
});

test('silent: denied permission does nothing and never asks', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'denied', api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(api.calls.length, 0);
  assert.equal(permissionsAsked(calls), 0);
});

test('silent: granted permission reuses the subscription and syncs it', async () => {
  const existing = makeSubscription();
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'granted', existing, api });
  const result = await silentSync(env);
  assert.equal(result.ok, true);
  assert.equal(result.created, false);
  assert.equal(postCalls(api).length, 1);
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
  assert.equal(permissionsAsked(calls), 0);
});

test('silent: granted permission with no subscription recovers it without a prompt', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'granted', existing: null, api });
  const result = await silentSync(env);
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(calls.filter((c) => Array.isArray(c) && c[0] === 'subscribe').length, 1);
  assert.equal(permissionsAsked(calls), 0);
  assert.equal(postCalls(api).length, 1);
});

test('silent: existing subscription + missing backend record is re-synced exactly once', async () => {
  const existing = makeSubscription();
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'granted', existing, api });
  const result = await silentSync(env, { force: true });
  assert.equal(result.ok, true);
  assert.equal(postCalls(api).length, 1);
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
  assert.equal(permissionsAsked(calls), 0);
});

test('silent: a sync failure keeps the subscription and never asks for permission', async () => {
  const existing = makeSubscription();
  const api = makeApi({ post: async () => { throw Object.assign(new Error('gone'), { status: 410 }); } });
  const { env, calls, state } = makeEnv({ permission: 'granted', existing, api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'sync-failed');
  assert.equal(state.unsubscribed, false);
  assert.equal(permissionsAsked(calls), 0);
});

test('silent: concurrent calls share one in-flight sync (StrictMode safe)', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'granted', api });
  const [a, b] = await Promise.all([silentSync(env), silentSync(env)]);
  assert.deepEqual(a, b);
  assert.equal(api.calls.filter((c) => c[0] === 'GET').length, 1);
  assert.equal(postCalls(api).length, 1);
  assert.equal(calls.filter((c) => c === 'getRegistration').length, 1);
});

test('silent: calls within the throttle window are skipped', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', api });
  await silentSync(env);
  const second = await silentSync(env);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'throttled');
  assert.equal(postCalls(api).length, 1);
  assert.ok(SYNC_THROTTLE_MS >= 10_000);
});

test('silent: force bypasses the throttle (bounded user retry)', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', api });
  await silentSync(env);
  const retried = await silentSync(env, { force: true });
  assert.equal(retried.ok, true);
  assert.equal(postCalls(api).length, 2);
});

test('silent: throttle is per account, so an account switch always syncs', async () => {
  const api = makeApi();
  const a = makeEnv({ permission: 'granted', api, userId: 7 });
  const b = makeEnv({ permission: 'granted', api, userId: 8 });
  assert.equal((await silentSync(a.env)).ok, true);
  assert.equal((await silentSync(b.env)).ok, true);
  assert.equal(postCalls(api).length, 2);
});

test('silent: the device endpoint is never sent with a user id', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', api, userId: 42 });
  await silentSync(env);
  const body = postCalls(api)[0][2];
  assert.deepEqual(Object.keys(body).sort(), ['auth', 'endpoint', 'p256dh']);
  assert.equal(JSON.stringify(body).includes('42'), false);
});

test('silent: no registration is created via /sw.js and then synced', async () => {
  const api = makeApi();
  const { env, calls } = makeEnv({ permission: 'granted', hasRegistration: false, api });
  const result = await silentSync(env);
  assert.equal(result.ok, true);
  const registers = calls.filter((c) => Array.isArray(c) && c[0] === 'register');
  assert.equal(registers.length, 1);
  assert.equal(registers[0][1], SW_URL);
  assert.equal(postCalls(api).length, 1);
});

test('silent: registration failure reports diagnostics without throwing', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', hasRegistration: false, registerThrows: true, api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'register-failed');
  assert.equal(postCalls(api).length, 0);
});

test('silent: subscribe failure reports diagnostics and does not POST', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', existing: null, subscribeThrows: true, api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'subscribe-failed');
  assert.equal(postCalls(api).length, 0);
});

test('silent: unconfigured server performs no subscription work', async () => {
  const api = makeApi({ configured: false });
  const { env, calls } = makeEnv({ permission: 'granted', api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not-configured');
  assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'subscribe'), false);
});

test('silent: missing API client is a no-op, not a crash', async () => {
  const { env } = makeEnv({ permission: 'granted', api: null });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-api');
});

test('silent: unsupported browsers report unsupported', async () => {
  const result = await silentSync({});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported');
});

test('silent: transient 5xx is retried exactly twice then reported', async () => {
  let attempts = 0;
  const api = makeApi({
    post: async () => {
      attempts += 1;
      throw Object.assign(new Error('unavailable'), { status: 502 });
    },
  });
  const { env } = makeEnv({ permission: 'granted', api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(attempts, 2);
});

test('silent: 410 from the push service is not retried client-side and never unsubscribes', async () => {
  let attempts = 0;
  const existing = makeSubscription();
  const api = makeApi({
    post: async () => {
      attempts += 1;
      throw Object.assign(new Error('expired'), { status: 410 });
    },
  });
  const { env, state } = makeEnv({ permission: 'granted', existing, api });
  const result = await silentSync(env);
  assert.equal(result.ok, false);
  assert.equal(attempts, 1);
  assert.equal(state.unsubscribed, false, 'server-side 404/410 cleanup stays authoritative');
});

test('resetPushSyncState clears throttling between sessions', async () => {
  const api = makeApi();
  const { env } = makeEnv({ permission: 'granted', api });
  await silentSync(env);
  assert.equal((await silentSync(env)).reason, 'throttled');
  resetPushSyncState();
  assert.equal((await silentSync(env)).ok, true);
  assert.equal(postCalls(api).length, 2);
});
