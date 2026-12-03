/**
 * pushTest.js — Web Push backend, LOCAL-ONLY.
 *
 * Covers:
 *   A) Migration shape (tables, notification columns, admin_broadcast CHECK)
 *   B) Auth + VAPID public-key / status endpoints
 *   C) Subscribe validation, idempotent upsert, device→account reassignment
 *   D) Automatic dispatch through the existing notification service
 *      (payload, stored url, lock-screen-safe sensitive copy)
 *   E) Expired (410) deactivation, failed (5xx) retention
 *   F) Dedupe of the underlying notification system still works
 *   G) Inbox API exposes the stored url for the future frontend stage
 *   H) Unsubscribe
 *
 * The push transport is STUBBED — nothing leaves this machine and no real
 * VAPID keys are used (throwaway pair generated in-process). Never runs
 * against a remote DB (pgTestClient guard).
 *
 * Usage: cd backend && node tests/pushTest.js
 */
import 'dotenv/config';
import http from 'node:http';
import bcrypt from 'bcryptjs';

process.env.PUSH_RATE_LIMIT = '0';
process.env.PUSH_ENABLED = '1';
process.env.PUSH_DRY_RUN = '0';
const { generateVAPIDKeys } = await import('web-push');
const TEST_KEYS = generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = TEST_KEYS.publicKey;
process.env.VAPID_PRIVATE_KEY = TEST_KEYS.privateKey;
process.env.VAPID_SUBJECT = 'mailto:push-test@localhost';

const { openTestDb } = await import('./pgTestClient.js');
const { createApp } = await import('../src/app.js');
const pushService = await import('../src/services/pushService.js');
const { notify } = await import('../src/services/notificationService.js');
const { hashEndpoint } = await import('../src/services/pushSubscriptionService.js');

const stamp = Date.now();
const pad = (n) => String(n).padStart(2, '0');
const d0 = new Date(stamp);
const RUN_START_TS = `${d0.getFullYear()}-${pad(d0.getMonth() + 1)}-${pad(d0.getDate())} ${pad(d0.getHours())}:${pad(d0.getMinutes())}:${pad(d0.getSeconds())}`;
const EMAIL = (tag) => `pushtest.${tag}.${stamp}@example.com`;
const PASSWORD = 'Pushtest1!pass';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 60 - t.length))}`);

const KEY = (c) => c.repeat(80); // valid base64url charset
const SUB = (path) => ({
  endpoint: `https://push.example.test${path}`,
  p256dh: `${'B'}${KEY('A')}`,
  auth: 'A'.repeat(22),
});

/** Local stub transport: records sends, simulates 410/5xx endpoints. */
const sent = [];
pushService.setPushTransport(async (subscription, payload) => {
  if (subscription.endpoint.includes('/gone')) {
    const err = new Error('subscription gone');
    err.statusCode = 410;
    throw err;
  }
  if (subscription.endpoint.includes('/fail')) {
    const err = new Error('push service unavailable');
    err.statusCode = 503;
    err.code = 'mock_fail';
    throw err;
  }
  sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
  return { statusCode: 201 };
});

async function waitFor(fn, { timeout = 6000, interval = 100 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) return null;
    await new Promise((r) => setTimeout(r, interval));
  }
}

async function main() {
  const server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${server.address().port}`;

  async function call(method, p, { body, token } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let json = null;
    try { json = await res.json(); } catch { /* fine */ }
    return { status: res.status, json, message: json?.message || '' };
  }

  const fixtureIds = [];
  let conn;
  try {
    conn = await openTestDb();

    section('Setup: fixtures');
    await conn.query(
      `INSERT INTO roles (role_name, description) VALUES
         ('VISITOR','x'),('MEMBER','x'),('ADMIN','x'),('AUTHORITY','x')
       ON CONFLICT DO NOTHING`
    );
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag, role, batch) => {
      const [res] = await conn.query(
        `INSERT INTO users (role_id, first_name, last_name, email, password_hash, status, is_active, token_version)
         SELECT role_id, ?, 'PushTester', ?, ?, 'approved', 1, 0
           FROM roles WHERE role_name = ? RETURNING user_id`,
        [tag, EMAIL(tag), hash, role]
      );
      const id = Number(res.insertId);
      fixtureIds.push(id);
      await conn.query(`INSERT INTO profiles (user_id, ssc_batch) VALUES (?, ?)`, [id, batch]);
      return id;
    };
    const memberId = await mkUser('member', 'MEMBER', 2011);
    const adminId = await mkUser('admin', 'ADMIN', 1999);

    const login = async (email) => {
      const r = await call('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
      return r.json?.data?.token || null;
    };
    const memberToken = await login(EMAIL('member'));
    const adminToken = await login(EMAIL('admin'));
    check('fixture logins work', Boolean(memberToken && adminToken));

    // ── A) Migration shape ────────────────────────────────────────────────
    section('A) Migration shape');
    const [tables] = await conn.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name IN ('push_subscriptions','push_deliveries')`
    );
    check('push_subscriptions + push_deliveries exist', tables.length === 2, JSON.stringify(tables));
    const [cols] = await conn.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'notifications'
          AND column_name IN ('campaign_id','url')`
    );
    check('notifications.campaign_id + url exist', cols.length === 2, JSON.stringify(cols));
    const [ck] = await conn.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'notifications'::regclass AND conname = 'ck_notif_type'`
    );
    check('ck_notif_type allows admin_broadcast', ck[0]?.def?.includes('admin_broadcast'));
    check('ck_notif_type still allows contribution_updated', ck[0]?.def?.includes('contribution_updated'));

    // ── B) Auth + config endpoints ───────────────────────────────────────
    section('B) Public-key / status endpoints');
    const anonKey = await call('GET', '/api/push/public-key');
    const anonStatus = await call('GET', '/api/push/status');
    check('public-key requires auth (401)', anonKey.status === 401, `status ${anonKey.status}`);
    check('status requires auth (401)', anonStatus.status === 401, `status ${anonStatus.status}`);

    const keyRes = await call('GET', '/api/push/public-key', { token: memberToken });
    check('public-key reports configured', keyRes.status === 200 && keyRes.json?.data?.configured === true, `status ${keyRes.status}`);
    check('public-key matches the configured VAPID public key', keyRes.json?.data?.public_key === TEST_KEYS.publicKey);
    const status0 = await call('GET', '/api/push/status', { token: memberToken });
    check('status starts with 0 subscriptions', status0.json?.data?.subscription_count === 0, JSON.stringify(status0.json?.data));

    // ── C) Subscribe validation / upsert / reassignment ──────────────────
    section('C) Subscribe validation, upsert, reassignment');
    const empty = await call('POST', '/api/push/subscribe', { token: memberToken, body: {} });
    check('empty subscription refused (400)', empty.status === 400, `status ${empty.status}`);
    const httpEndpoint = await call('POST', '/api/push/subscribe', {
      token: memberToken,
      body: { ...SUB('/x'), endpoint: 'http://insecure.example.test/x' },
    });
    check('non-https endpoint refused (400)', httpEndpoint.status === 400, `status ${httpEndpoint.status}`);
    const badKey = await call('POST', '/api/push/subscribe', {
      token: memberToken,
      body: { ...SUB('/x'), p256dh: 'not a key!' },
    });
    check('invalid p256dh refused (400)', badKey.status === 400, `status ${badKey.status}`);

    const sub1 = await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/member/ok') });
    check('valid subscribe -> 201', sub1.status === 201, `status ${sub1.status}`);
    const subId = sub1.json?.data?.subscription_id;
    const sub2 = await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/member/ok') });
    check('repeat subscribe is idempotent (same row)', sub2.status === 201 && sub2.json?.data?.subscription_id === subId,
      `${sub2.json?.data?.subscription_id} vs ${subId}`);
    const [rowsAfterUpsert] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = ? AND is_active = 1`,
      [memberId]
    );
    check('only one active row for the endpoint', rowsAfterUpsert[0].n === 1, String(rowsAfterUpsert[0].n));

    const status1 = await call('GET', '/api/push/status', { token: memberToken });
    check('status reports 1 subscription', status1.json?.data?.subscription_count === 1, JSON.stringify(status1.json?.data));

    const reassign = await call('POST', '/api/push/subscribe', { token: adminToken, body: SUB('/member/ok') });
    check('same endpoint from another account reassigns', reassign.status === 201 && reassign.json?.data?.reassigned === true);
    const [ownerRow] = await conn.query(
      `SELECT user_id FROM push_subscriptions WHERE endpoint_hash = ?`,
      [hashEndpoint(SUB('/member/ok').endpoint)]
    );
    check('row now belongs to the admin account', Number(ownerRow[0]?.user_id) === adminId, String(ownerRow[0]?.user_id));
    const memberStatusAfter = await call('GET', '/api/push/status', { token: memberToken });
    check('previous owner no longer has an active device', memberStatusAfter.json?.data?.subscription_count === 0);

    const backToMember = await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/member/ok') });
    check('device switching back reassigns again', backToMember.json?.data?.reassigned === true);

    // ── D) Automatic dispatch via the central notification service ───────
    section('D) Automatic dispatch (notice)');
    const automatic = await notify(memberId, 'Test notice', 'A notice for the community.', 'new_notice', {
      entityType: 'notice',
      entityId: 999999,
    });
    check('notification created through central service', automatic.created === 1, JSON.stringify(automatic));
    const [autoRows] = await conn.query(
      `SELECT notification_id, url, title, message FROM notifications
        WHERE recipient_id = ? AND type = 'new_notice' ORDER BY notification_id DESC LIMIT 1`,
      [memberId]
    );
    const autoNotif = autoRows[0];
    check('stored url points at the notices page', autoNotif?.url === '/notices', String(autoNotif?.url));
    const autoDelivery = await waitFor(async () => {
      const [rows] = await conn.query(
        `SELECT * FROM push_deliveries WHERE notification_id = ? LIMIT 1`,
        [autoNotif.notification_id]
      );
      return rows[0] || null;
    });
    check('push delivery recorded as sent', autoDelivery?.status === 'sent', JSON.stringify(autoDelivery));
    const payloadEntry = await waitFor(() => sent.find((s) => s.payload.notification_id === Number(autoNotif.notification_id)));
    check('transport received the payload', Boolean(payloadEntry));
    check('payload title/body are the notification copy',
      payloadEntry?.payload?.title === 'Test notice' && payloadEntry?.payload?.body === 'A notice for the community.');
    check('payload url = /notices', payloadEntry?.payload?.url === '/notices', String(payloadEntry?.payload?.url));
    check('payload carries the notification id + type',
      payloadEntry?.payload?.type === 'new_notice' && payloadEntry?.payload?.notification_id === Number(autoNotif.notification_id));

    // ── E) Sensitive copy ────────────────────────────────────────────────
    section('E) Sensitive types use lock-screen-safe copy');
    await call('POST', '/api/push/subscribe', { token: adminToken, body: SUB('/admin/ok') });
    const sensitive = await notify(adminId, 'Alice paid ৳500 (TXN-SECRET-123)', 'Payment from Alice, ৳500, txn TXN-SECRET-123', 'payment_pending');
    check('sensitive notification created', sensitive.created === 1, JSON.stringify(sensitive));
    const [sensRows] = await conn.query(
      `SELECT notification_id, message FROM notifications
        WHERE recipient_id = ? AND type = 'payment_pending' ORDER BY notification_id DESC LIMIT 1`,
      [adminId]
    );
    const sensNotif = sensRows[0];
    check('in-app notification keeps full detail', /Alice/.test(sensNotif?.message) && /TXN-SECRET-123/.test(sensNotif?.message));
    const sensDelivery = await waitFor(async () => {
      const [rows] = await conn.query(`SELECT * FROM push_deliveries WHERE notification_id = ? LIMIT 1`, [sensNotif.notification_id]);
      return rows[0] || null;
    });
    check('push preview title is generic', sensDelivery?.title === 'Payment awaiting review', String(sensDelivery?.title));
    check('push preview body leaks no member/amount/txn',
      !/Alice|500|TXN-SECRET/.test(sensDelivery?.body || ''), String(sensDelivery?.body));

    // ── F) Expired / failed subscriptions ────────────────────────────────
    section('F) Expired (410) and failed (5xx) subscriptions');
    await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/member/gone') });
    const jobNotif = await notify(memberId, 'New job', 'A job was posted.', 'new_job', {
      entityType: 'job', entityId: 888888,
    });
    check('job notification created', jobNotif.created === 1);
    const [jobRows] = await conn.query(
      `SELECT notification_id FROM notifications WHERE recipient_id = ? AND type = 'new_job'
        ORDER BY notification_id DESC LIMIT 1`,
      [memberId]
    );
    const jobId = jobRows[0].notification_id;
    const jobDeliveries = await waitFor(async () => {
      const [rows] = await conn.query(`SELECT * FROM push_deliveries WHERE notification_id = ?`, [jobId]);
      return rows.length >= 2 ? rows : null;
    });
    const okDelivery = jobDeliveries?.find((d) => d.status === 'sent');
    const goneDelivery = jobDeliveries?.find((d) => d.status === 'expired');
    check('healthy device delivered', Boolean(okDelivery), JSON.stringify(jobDeliveries));
    check('410 device marked expired', Boolean(goneDelivery), JSON.stringify(jobDeliveries));
    const [goneRow] = await conn.query(
      `SELECT is_active FROM push_subscriptions WHERE endpoint_hash = ?`,
      [hashEndpoint(SUB('/member/gone').endpoint)]
    );
    check('expired subscription deactivated', Number(goneRow[0]?.is_active) === 0, JSON.stringify(goneRow[0]));

    await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/member/fail') });
    await notify(memberId, 'New poll', 'A poll is open.', 'new_poll', { entityType: 'poll', entityId: 777777 });
    const [pollRows] = await conn.query(
      `SELECT notification_id FROM notifications WHERE recipient_id = ? AND type = 'new_poll'
        ORDER BY notification_id DESC LIMIT 1`,
      [memberId]
    );
    const failDelivery = await waitFor(async () => {
      const [rows] = await conn.query(
        `SELECT * FROM push_deliveries WHERE notification_id = ? AND status = 'failed' LIMIT 1`,
        [pollRows[0].notification_id]
      );
      return rows[0] || null;
    });
    check('5xx device marked failed', failDelivery?.status === 'failed', JSON.stringify(failDelivery));
    check('failed delivery keeps the error code + status', failDelivery?.http_status === 503 && failDelivery?.error_code === 'mock_fail');
    const [failRow] = await conn.query(
      `SELECT is_active FROM push_subscriptions WHERE endpoint_hash = ?`,
      [hashEndpoint(SUB('/member/fail').endpoint)]
    );
    check('failed subscription stays active for retry', Number(failRow[0]?.is_active) === 1, JSON.stringify(failRow[0]));

    // ── G) Dedupe + inbox url ───────────────────────────────────────────
    section('G) Dedupe unchanged + inbox exposes url');
    const dedupe1 = await notify(memberId, 'Help update', 'Your help request changed.', 'new_help', {
      entityType: 'help_request', entityId: 424242,
    });
    const dedupe2 = await notify(memberId, 'Help update', 'Your help request changed.', 'new_help', {
      entityType: 'help_request', entityId: 424242,
    });
    check('first help notification created', dedupe1.created === 1, JSON.stringify(dedupe1));
    check('duplicate within window suppressed', dedupe2.created === 0, JSON.stringify(dedupe2));
    const [helpRows] = await conn.query(
      `SELECT notification_id FROM notifications WHERE recipient_id = ? AND type = 'new_help'
        ORDER BY notification_id DESC LIMIT 1`,
      [memberId]
    );
    await waitFor(async () => {
      const [rows] = await conn.query('SELECT 1 FROM push_deliveries WHERE notification_id = ?', [helpRows[0].notification_id]);
      return rows.length > 0;
    });

    const inbox = await call('GET', '/api/notifications?limit=50', { token: memberToken });
    const inboxItems = inbox.json?.data?.notifications || [];
    const noticeItem = inboxItems.find((n) => n.type === 'new_notice');
    check('inbox returns the stored url', noticeItem?.url === '/notices', String(noticeItem?.url));

    // ── H) Unsubscribe ──────────────────────────────────────────────────
    section('H) Unsubscribe');
    const statusBefore = (await call('GET', '/api/push/status', { token: memberToken })).json?.data?.subscription_count;
    const unsub = await call('DELETE', '/api/push/unsubscribe', { token: memberToken, body: { endpoint: SUB('/member/ok').endpoint } });
    check('unsubscribe deactivates the device', unsub.status === 200 && unsub.json?.data?.deactivated === true);
    const statusEnd = await call('GET', '/api/push/status', { token: memberToken });
    check('status count drops by exactly one',
      statusEnd.json?.data?.subscription_count === statusBefore - 1,
      `${statusBefore} -> ${statusEnd.json?.data?.subscription_count}`);
    const unsubAgain = await call('DELETE', '/api/push/unsubscribe', { token: memberToken, body: { endpoint: SUB('/member/ok').endpoint } });
    check('unsubscribe is idempotent (200, deactivated=false)', unsubAgain.status === 200 && unsubAgain.json?.data?.deactivated === false);
    const unsubOther = await call('DELETE', '/api/push/unsubscribe', { token: adminToken, body: { endpoint: SUB('/member/ok').endpoint } });
    check('another account cannot deactivate someone else\'s device', unsubOther.json?.data?.deactivated === false);
  } finally {
    if (conn) {
      if (fixtureIds.length) {
        const ids = `(${fixtureIds.map((n) => Number(n)).join(',')})`;
        await conn.query(`DELETE FROM push_deliveries WHERE user_id IN ${ids}`);
        await conn.query(`DELETE FROM notifications WHERE recipient_id IN ${ids}`);
        await conn.query(`DELETE FROM push_subscriptions WHERE user_id IN ${ids}`);
        await conn.query(`DELETE FROM users WHERE user_id IN ${ids}`);
      }
      // A late fire-and-forget dispatch can insert between the deletes above;
      // its FKs are then SET NULL. Remove only this run's orphans.
      await conn.query(
        `DELETE FROM push_deliveries
          WHERE notification_id IS NULL AND subscription_id IS NULL AND user_id IS NULL
            AND created_at >= ?`,
        [RUN_START_TS]
      );
      await conn.end();
    }
    await new Promise((r) => server.close(r));
  }

  console.log(`\n${'='.repeat(50)}`);
  console.log(`PUSH TEST RESULT: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log(`\nFailures:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('pushTest crashed:', err);
  process.exit(1);
});
