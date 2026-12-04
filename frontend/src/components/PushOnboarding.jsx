import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api/client.js';
import {
  decidePushOnboarding,
  isOnboardingAttempted,
  isOnboardingDismissed,
  isPublicRoute,
  markOnboardingAttempted,
  markOnboardingDismissed,
} from '../lib/pushOnboardingState.js';
import {
  enablePushFromGesture,
  getPermission,
  isPushSupported,
  silentSync,
} from '../lib/pushLifecycle.js';

const DESCRIPTION = 'Never miss important alumni updates, upcoming events, notices, and community announcements. Enable notifications to stay connected with your alumni community.';

/**
 * One-time push onboarding. Thin view over the decision function in
 * pushOnboardingState + the lifecycle in pushLifecycle; it owns no push logic
 * of its own and never renders on public routes or for signed-out users.
 */
export default function PushOnboarding() {
  const { user, authReady } = useAuth();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const closeTimerRef = useRef(null);
  const primaryRef = useRef(null);

  const userId = user?.user_id ?? null;
  const env = useMemo(() => ({ api, userId }), [userId]);

  const closeSoon = useCallback(() => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setOpen(false);
    }, 1500);
  }, []);

  const evaluate = useCallback(() => {
    const decision = decidePushOnboarding({
      supported: isPushSupported(),
      authReady,
      hasUser: Boolean(user),
      isPublic: isPublicRoute(pathname),
      permission: getPermission(),
      dismissed: isOnboardingDismissed(),
      attempted: isOnboardingAttempted(),
    });
    if (decision === 'silent-sync') {
      setOpen(false);
      setError('');
      setEnabled(false);
      silentSync(env);
      return;
    }
    if (decision === 'show') {
      setError('');
      setEnabled(false);
      setOpen(true);
      return;
    }
    setOpen(false);
    setError('');
    setEnabled(false);
  }, [authReady, user, pathname, env]);

  useEffect(() => {
    mountedRef.current = true;
    evaluate();
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, [evaluate]);

  // Recovery when permission changes outside the app (Android/browser site
  // settings): re-run the state machine on focus/visibility, throttled by the
  // lifecycle itself.
  useEffect(() => {
    const onWake = () => {
      if (busyRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      evaluate();
    };
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [evaluate]);

  const handleMaybeLater = useCallback(() => {
    if (busyRef.current || enabled) return;
    markOnboardingDismissed();
    setOpen(false);
    setError('');
    setEnabled(false);
  }, [enabled]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') handleMaybeLater();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, handleMaybeLater]);

  useEffect(() => {
    if (open && !busy && !enabled) primaryRef.current?.focus();
  }, [open, busy, enabled]);

  const handleEnable = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setEnabled(false);
    try {
      const result = await enablePushFromGesture(env);
      if (!mountedRef.current) return;
      if (result.ok) {
        setEnabled(true);
        closeSoon();
        return;
      }
      if (result.status === 'not-granted') {
        // Prompt dismissed (permission still default): suppress permanently.
        if (result.permission !== 'denied') markOnboardingAttempted();
        setOpen(false);
        return;
      }
      setError(
        result.status === 'not-configured'
          ? 'Notifications are not available right now. In-app notifications still work.'
          : result.status === 'unsupported'
            ? 'Notifications are not supported on this browser.'
            : 'Notifications were allowed, but we could not finish setup. Please try again.',
      );
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await silentSync(env, { force: true });
      if (!mountedRef.current) return;
      if (result.ok) {
        setEnabled(true);
        closeSoon();
      } else {
        setError('We still could not reach the server. Please try again.');
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 px-4" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="push-onboarding-title"
        aria-describedby="push-onboarding-desc"
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl"
      >
        <h2 id="push-onboarding-title" className="text-xl font-bold text-ink">
          Stay Connected with BSSAA!
        </h2>
        <p id="push-onboarding-desc" className="mt-2 text-sm text-ink-soft">
          {DESCRIPTION}
        </p>

        {enabled ? (
          <p className="mt-5 rounded-lg bg-forest/10 px-3 py-2 text-sm font-medium text-moss">
            Notifications enabled on this device.
          </p>
        ) : (
          <>
            {error && (
              <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600" role="alert">
                {error}
              </p>
            )}
            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={handleMaybeLater}
                disabled={busy}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-60"
              >
                Maybe Later
              </button>
              {error ? (
                <button
                  type="button"
                  onClick={handleRetry}
                  disabled={busy}
                  className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
                >
                  {busy ? 'Retrying…' : 'Retry'}
                </button>
              ) : (
                <button
                  type="button"
                  ref={primaryRef}
                  onClick={handleEnable}
                  disabled={busy}
                  className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
                >
                  {busy ? 'Enabling…' : 'Enable Notifications'}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
