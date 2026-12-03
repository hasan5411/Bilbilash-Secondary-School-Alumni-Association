import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { Card, Button, Alert } from './ui.jsx';

/**
 * Per-device Web Push control for the Profile page.
 *
 * A subscription is bound to ONE browser/device, not to the account: the card
 * therefore reads the local PushSubscription for "this device" and the server
 * status only for the total device count. Enabling registers the service
 * worker on demand so the flow also works in dev, where main.jsx does not
 * register it.
 */

const hasPushSupport = () => (
  typeof window !== 'undefined'
  && 'serviceWorker' in navigator
  && 'PushManager' in window
  && 'Notification' in window
);

/** VAPID public key is URL-safe base64; PushManager needs raw bytes. */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function ensureRegistration() {
  let reg = await navigator.serviceWorker.getRegistration();
  if (!reg) {
    await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
  }
  return navigator.serviceWorker.ready;
}

export default function PushSettingsCard() {
  const supported = hasPushSupport();
  const [loading, setLoading] = useState(supported);
  const [status, setStatus] = useState(null);
  const [permission, setPermission] = useState(supported ? Notification.permission : 'unsupported');
  const [localSub, setLocalSub] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    if (!supported) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const [statusRes, reg] = await Promise.all([
          api.get('/api/push/status'),
          navigator.serviceWorker.getRegistration(),
        ]);
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (cancelled) return;
        setStatus(statusRes.data);
        setLocalSub(sub || null);
        setPermission(Notification.permission);
      } catch (e) {
        if (!cancelled) setMsg({ kind: 'error', text: e.message || 'Could not load notification settings.' });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [supported]);

  const enable = async () => {
    setBusy(true); setMsg(null);
    try {
      const keyRes = await api.get('/api/push/public-key');
      const publicKey = keyRes.data?.public_key;
      if (!keyRes.data?.configured || !publicKey) {
        throw new Error('Push notifications are not configured on the server yet.');
      }

      const perm = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
      setPermission(perm);
      if (perm !== 'granted') {
        setMsg({
          kind: perm === 'denied' ? 'error' : 'info',
          text: perm === 'denied'
            ? 'Notifications are blocked for this site. Allow them in your browser’s site settings, then reload this page.'
            : 'Notification permission was not granted, so nothing was enabled.',
        });
        return;
      }

      const reg = await ensureRegistration();
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }
      // The API takes FLAT keys; PushSubscription.toJSON() nests them under
      // `keys`, so sending it directly would be rejected as an invalid key.
      const json = sub.toJSON();
      const saved = await api.post('/api/push/subscribe', {
        endpoint: json.endpoint,
        p256dh: json.keys?.p256dh,
        auth: json.keys?.auth,
      });
      setLocalSub(sub);
      const statusRes = await api.get('/api/push/status');
      setStatus(statusRes.data);
      setMsg({ kind: 'success', text: saved.message || 'Push notifications enabled on this device.' });
    } catch (e) {
      setMsg({
        kind: 'error',
        text: e?.name === 'AbortError'
          ? 'Your browser could not reach its push service. Check your connection and try again.'
          : e.message || 'Could not enable push notifications.',
      });
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true); setMsg(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = localSub || (reg ? await reg.pushManager.getSubscription() : null);
      if (sub) {
        // Server first: if it fails, the local subscription stays so the two
        // do not drift apart.
        await api.del('/api/push/unsubscribe', { endpoint: sub.endpoint });
        await sub.unsubscribe();
      }
      setLocalSub(null);
      const statusRes = await api.get('/api/push/status');
      setStatus(statusRes.data);
      setMsg({ kind: 'success', text: 'Push notifications disabled on this device.' });
    } catch (e) {
      setMsg({ kind: 'error', text: e.message || 'Could not disable push notifications.' });
    } finally {
      setBusy(false);
    }
  };

  if (!supported) {
    return (
      <Card className="mt-4">
        <h2 className="font-bold text-ink">Push Notifications</h2>
        <p className="mt-1 text-sm text-ink-soft">
          This browser does not support push notifications. On iPhone or iPad, add the app to the
          Home Screen and open it from there.
        </p>
      </Card>
    );
  }

  const statusLoaded = !!status;
  const configured = statusLoaded && !!status.configured && status.enabled !== false;
  const deviceCount = Number(status?.subscription_count) || 0;
  const enabledHere = !!localSub;

  return (
    <Card className="mt-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-bold text-ink">Push Notifications</h2>
          <p className="text-xs text-ink-soft">
            Get alerts on this device for notices, events, payments and admin messages — even when
            the app is closed.
          </p>
        </div>
        {enabledHere && (
          <span className="rounded-full bg-forest/10 px-3 py-1 text-xs font-bold text-moss">
            On for this device
          </span>
        )}
      </div>

      {loading && <p className="text-sm text-ink-soft">Checking notification settings…</p>}
      {msg && <div className="mt-2"><Alert kind={msg.kind}>{msg.text}</Alert></div>}

      {!loading && statusLoaded && !configured && (
        <div className="mt-2">
          <Alert kind="info">
            Push notifications are not available right now. In-app notifications keep working as
            usual.
          </Alert>
        </div>
      )}

      {!loading && configured && permHint(permission) && (
        <div className="mt-2">
          <Alert kind="info">{permHint(permission)}</Alert>
        </div>
      )}

      {!loading && configured && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {enabledHere ? (
            <Button variant="outline" onClick={disable} disabled={busy}>
              {busy ? 'Disabling…' : 'Disable on this device'}
            </Button>
          ) : permission === 'denied' ? null : (
            <Button onClick={enable} disabled={busy}>
              {busy ? 'Enabling…' : 'Enable push notifications'}
            </Button>
          )}
          <span className="text-xs text-ink-soft">
            {deviceCount > 0
              ? `Enabled on ${deviceCount} device${deviceCount === 1 ? '' : 's'}.`
              : 'Not enabled on any device yet.'}
            {!enabledHere && deviceCount > 0 && permission !== 'denied'
              ? ' You can enable it on this device too.'
              : ''}
          </span>
        </div>
      )}
    </Card>
  );
}

function permHint(permission) {
  if (permission === 'denied') {
    return 'Notifications are blocked for this site. Allow them in your browser’s site settings, then reload this page. Enabling and disabling on other devices is unaffected.';
  }
  return '';
}
