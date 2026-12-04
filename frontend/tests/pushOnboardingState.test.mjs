import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTEMPTED_KEY,
  DISMISSED_KEY,
  decidePushOnboarding,
  isOnboardingAttempted,
  isOnboardingDismissed,
  isPublicRoute,
  markOnboardingAttempted,
  markOnboardingDismissed,
} from '../src/lib/pushOnboardingState.js';

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

const base = {
  supported: true,
  authReady: true,
  hasUser: true,
  isPublic: false,
  permission: 'default',
  dismissed: false,
  attempted: false,
};

const decide = (overrides = {}) => decidePushOnboarding({ ...base, ...overrides });

let storage;
beforeEach(() => { storage = memoryStorage(); });

/* ── Decision priority ─────────────────────────────────────────────────── */

test('A: unsupported browsers never get onboarding or sync', () => {
  assert.equal(decide({ supported: false, permission: 'granted' }), 'none');
});

test('B: auth not ready suppresses onboarding even when otherwise eligible', () => {
  assert.equal(decide({ authReady: false }), 'none');
});

test('B: signed-out users get nothing (public or protected)', () => {
  assert.equal(decide({ hasUser: false }), 'none');
  assert.equal(decide({ hasUser: false, isPublic: true }), 'none');
});

test('C: permanent dismissal blocks onboarding but not silent recovery once permission is granted', () => {
  assert.equal(decide({ dismissed: true, permission: 'granted' }), 'silent-sync');
});

test('C: permanent dismissal suppresses onboarding on protected routes', () => {
  assert.equal(decide({ dismissed: true, permission: 'default' }), 'none');
});

test('D: granted permission chooses silent sync, not the popup', () => {
  assert.equal(decide({ permission: 'granted', isPublic: true }), 'silent-sync');
  assert.equal(decide({ permission: 'granted', isPublic: false }), 'silent-sync');
});

test('E: denied permission shows nothing', () => {
  assert.equal(decide({ permission: 'denied' }), 'none');
  assert.equal(decide({ permission: 'denied', attempted: true }), 'none');
});

test('F: default permission on a protected route shows onboarding', () => {
  assert.equal(decide(), 'show');
});

test('F: public routes never show onboarding', () => {
  assert.equal(decide({ isPublic: true }), 'none');
});

test('G: a dismissed browser prompt (attempted flag) suppresses onboarding', () => {
  assert.equal(decide({ attempted: true }), 'none');
});

test('G: attempted does not block silent sync once permission is granted', () => {
  assert.equal(decide({ attempted: true, permission: 'granted' }), 'silent-sync');
});

test('unknown/unsupported permission values fall through to nothing', () => {
  assert.equal(decide({ permission: 'unsupported' }), 'none');
  assert.equal(decide({ permission: undefined }), 'none');
});

/* ── Dismissal persistence (device-level) ─────────────────────────────── */

test('dismissal flag is written once and read back', () => {
  assert.equal(isOnboardingDismissed(storage), false);
  markOnboardingDismissed(storage);
  assert.equal(storage.map.get(DISMISSED_KEY), '1');
  assert.equal(isOnboardingDismissed(storage), true);
});

test('dismissal survives refresh, logout and re-login (storage untouched)', () => {
  markOnboardingDismissed(storage);
  // Simulated logout: AuthContext only removes session keys.
  storage.setItem('token', 'jwt');
  storage.setItem('user', '{"user_id":1}');
  storage.removeItem('token');
  storage.removeItem('user');
  // Simulated refresh = same origin storage.
  assert.equal(isOnboardingDismissed(storage), true);
});

test('dismissal survives account switching on the same device', () => {
  storage.setItem('user', '{"user_id":1}');
  markOnboardingDismissed(storage);
  storage.setItem('user', '{"user_id":2}');
  assert.equal(isOnboardingDismissed(storage), true);
});

test('dismissal persists even if permission was reset to default', () => {
  markOnboardingDismissed(storage);
  assert.equal(decide({ dismissed: isOnboardingDismissed(storage), permission: 'default' }), 'none');
});

test('scenario 20: dismiss, then grant permission in browser settings -> silent recovery', () => {
  markOnboardingDismissed(storage);
  const dismissed = isOnboardingDismissed(storage);
  // Android/Chrome settings later grant permission on this already-dismissed device.
  assert.equal(decide({ dismissed, permission: 'granted' }), 'silent-sync');
  // Permission reset back to default stays suppressed.
  assert.equal(decide({ dismissed, permission: 'default' }), 'none');
});

test('attempted flag records a dismissed browser prompt independently', () => {
  assert.equal(isOnboardingAttempted(storage), false);
  markOnboardingAttempted(storage);
  assert.equal(storage.map.get(ATTEMPTED_KEY), '1');
  assert.equal(isOnboardingAttempted(storage), true);
  assert.equal(isOnboardingDismissed(storage), false);
});

test('storage failures are swallowed (private mode safe)', () => {
  const broken = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.equal(isOnboardingDismissed(broken), false);
  markOnboardingDismissed(broken);
  assert.equal(isOnboardingAttempted(broken), false);
  markOnboardingAttempted(broken);
});

test('missing storage is handled without throwing', () => {
  assert.equal(isOnboardingDismissed(null), false);
  assert.equal(isOnboardingAttempted(undefined), false);
});

/* ── Route classification ─────────────────────────────────────────────── */

test('public routes are recognised (Home, auth, directory list, notices, teachers)', () => {
  for (const path of ['/', '/login', '/register', '/forgot-password', '/reset-password', '/directory', '/notices', '/teachers']) {
    assert.equal(isPublicRoute(path), true, path);
  }
});

test('public detail route: /teachers/:id', () => {
  assert.equal(isPublicRoute('/teachers/42'), true);
  assert.equal(isPublicRoute('/teachers/42/'), true);
  assert.equal(isPublicRoute('/teachers/42?tab=info'), true);
});

test('protected routes are not public', () => {
  for (const path of ['/profile', '/jobs', '/events', '/notifications', '/admin', '/admin/push', '/payments', '/directory/42']) {
    assert.equal(isPublicRoute(path), false, path);
  }
});

test('prefix matching does not leak across route boundaries', () => {
  assert.equal(isPublicRoute('/teachers-extra'), false);
  assert.equal(isPublicRoute('/directory-extra'), false);
});

test('unknown/empty paths default to public (no popup during route resolution)', () => {
  assert.equal(isPublicRoute(''), true);
  assert.equal(isPublicRoute(undefined), true);
});
