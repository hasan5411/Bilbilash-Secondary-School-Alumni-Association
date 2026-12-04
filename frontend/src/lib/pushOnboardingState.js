/**
 * Device-level onboarding state + the single decision function that controls
 * whether the push onboarding popup may appear.
 *
 * Everything here is pure and injectable so it can be exercised from Node.
 */

export const DISMISSED_KEY = 'bssaa.push.onboarding.dismissed.v1';
export const ATTEMPTED_KEY = 'bssaa.push.onboarding.attempted.v1';

/** Routes that never show the onboarding popup (mirrors App.jsx). */
const PUBLIC_EXACT = new Set([
  '/',
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/directory',
  '/notices',
  '/teachers',
]);

/** Public sections with detail pages under them. `/directory/:id` is protected. */
const PUBLIC_PREFIXES = ['/teachers'];

export function isPublicRoute(pathname) {
  if (typeof pathname !== 'string' || !pathname) return true;
  const clean = pathname.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  if (PUBLIC_EXACT.has(clean)) return true;
  return PUBLIC_PREFIXES.some((prefix) => clean.startsWith(`${prefix}/`));
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readFlag(key, storage) {
  try {
    const store = resolveStorage(storage);
    return store ? store.getItem(key) === '1' : false;
  } catch {
    return false;
  }
}

function writeFlag(key, storage) {
  try {
    const store = resolveStorage(storage);
    if (store) store.setItem(key, '1');
  } catch {
    // Private mode / storage disabled: absence of a flag must never throw.
  }
}

/** "Maybe Later" — permanent, device-scoped, survives logout/account switch. */
export function isOnboardingDismissed(storage) {
  return readFlag(DISMISSED_KEY, storage);
}

export function markOnboardingDismissed(storage) {
  writeFlag(DISMISSED_KEY, storage);
}

/** Set when the browser prompt was shown and did not grant permission. */
export function isOnboardingAttempted(storage) {
  return readFlag(ATTEMPTED_KEY, storage);
}

export function markOnboardingAttempted(storage) {
  writeFlag(ATTEMPTED_KEY, storage);
}

/**
 * Decision order is intentional and strict:
 *   unsupported -> auth not ready/absent -> permission granted (silent sync) ->
 *   permission denied (nothing) -> permanent dismissal -> permission default +
 *   not dismissed + protected route (onboarding).
 *
 * Permanent dismissal suppresses the popup for the life of the browser profile
 * (a permission reset back to `default` never makes onboarding eligible again),
 * but it does not suppress silent recovery when the user later grants
 * permission through Android/browser settings.
 *
 * @returns {'none'|'silent-sync'|'show'}
 */
export function decidePushOnboarding({
  supported,
  authReady,
  hasUser,
  isPublic,
  permission,
  dismissed,
  attempted,
}) {
  if (!supported) return 'none';
  if (!authReady || !hasUser) return 'none';
  if (permission === 'granted') return 'silent-sync';
  if (permission === 'denied') return 'none';
  if (dismissed) return 'none';
  if (permission !== 'default') return 'none';
  if (isPublic) return 'none';
  if (attempted) return 'none';
  return 'show';
}
