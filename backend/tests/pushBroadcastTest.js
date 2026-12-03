/**
 * pushBroadcastTest.js — admin broadcast + delivery audit, LOCAL-ONLY.
 *
 * Covers:
 *   A) Authorization (auth required; MEMBER refused; ADMIN + AUTHORITY allowed)
 *   B) Audience targeting: all / batches / roles / members
 *   C) One in-app notification per recipient + one delivery per active device
 *   D) Validation (audience_type, batches, unsafe url, unknown role)
 *   E) Delivery report totals + privacy (no endpoint/keys exposed)
 *   F) Campaign listing
 *
 * Push transport is STUBBED — nothing leaves this machine. Every notification
 * and delivery this suite creates is deleted by campaign id in cleanup, even
 * when it landed on a pre-existing local account.
 *
 * Usage: cd backend && node tests/pushBroadcastTest.js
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

const stamp = Date.now();
const pad = (n) => String(n).padStart(2, '0');
const d0 = new Date(stamp);
const RUN_START_TS = `${d0.getFullYear()}-${pad(d0.getMonth() + 1)}-${pad(d0.getDate())} ${pad(d0.getHours())}:${pad(d0.getMinutes())}:${pad(d0.getSeconds())}`;
const EMAIL = (tag) => `pushtest.b.${tag}.${stamp}@example.com`;
const PASSWORD = 'Pushtest1!pass';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const section = (t) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 60 - t.length))}`);

const SUB = (path) => ({
  endpoint: `https://push.example.test${path}`,
  p256dh: `B${'A'.repeat(80)}`,
  auth: 'A'.repeat(22),
});

const sent = [];
pushService.setPushTransport(async (subscription, payload) => {
  sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
  return { statusCode: 201 };
});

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
  const campaignIds = [];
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
         SELECT role_id, ?, 'BroadcastTester', ?, ?, 'approved', 1, 0
           FROM roles WHERE role_name = ? RETURNING user_id`,
        [tag, EMAIL(tag), hash, role]
      );
      const id = Number(res.insertId);
      fixtureIds.push(id);
      await conn.query(`INSERT INTO profiles (user_id, ssc_batch) VALUES (?, ?)`, [id, batch]);
      return id;
    };
    const memberId = await mkUser('member', 'MEMBER', 2011);
    const member2Id = await mkUser('member2', 'MEMBER', 1998);
    const adminId = await mkUser('admin', 'ADMIN', 1999);
    const authorityId = await mkUser('authority', 'AUTHORITY', 2012);

    const login = async (email) => {
      const r = await call('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
      return r.json?.data?.token || null;
    };
    const memberToken = await login(EMAIL('member'));
    const member2Token = await login(EMAIL('member2'));
    const adminToken = await login(EMAIL('admin'));
    const authorityToken = await login(EMAIL('authority'));
    check('fixture logins work', Boolean(memberToken && member2Token && adminToken && authorityToken));

    await call('POST', '/api/push/subscribe', { token: memberToken, body: SUB('/b/member') });
    await call('POST', '/api/push/subscribe', { token: authorityToken, body: SUB('/b/authority') });

    // ── A) Authorization ────────────────────────────────────────────────
    section('A) Authorization');
    const anon = await call('POST', '/api/admin/push/broadcast', {
      body: { title: 'x', message: 'y', audience_type: 'all' },
    });
    check('anonymous broadcast refused (401)', anon.status === 401, `status ${anon.status}`);
    const memberTry = await call('POST', '/api/admin/push/broadcast', {
      token: memberToken,
      body: { title: 'x', message: 'y', audience_type: 'all' },
    });
    check('MEMBER broadcast refused (403)', memberTry.status === 403, `status ${memberTry.status}`);

    // ── B) Validation ───────────────────────────────────────────────────
    section('B) Validation');
    const badAudience = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'x', message: 'y', audience_type: 'everyone' },
    });
    check('unknown audience_type refused (422)', badAudience.status === 422, `status ${badAudience.status}`);
    const badBatch = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'x', message: 'y', audience_type: 'batches', batches: [1800] },
    });
    check('out-of-range batch refused (422)', badBatch.status === 422, `status ${badBatch.status}`);
    const badUrl = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'x', message: 'y', audience_type: 'all', url: 'javascript:alert(1)' },
    });
    check('unsafe url refused (400)', badUrl.status === 400, `status ${badUrl.status}`);
    const badRole = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'x', message: 'y', audience_type: 'roles', roles: 'SUPERUSER' },
    });
    check('unknown role refused (400)', badRole.status === 400, `status ${badRole.status}`);
    const emptyTitle = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: '', message: 'y', audience_type: 'all' },
    });
    check('empty title refused (422)', emptyTitle.status === 422, `status ${emptyTitle.status}`);

    // ── C) Broadcast to all ─────────────────────────────────────────────
    section('C) Broadcast to all');
    const all = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'Community update', message: 'The AGM is on Friday.', audience_type: 'all', url: '/notices' },
    });
    check('broadcast -> 201', all.status === 201, `status ${all.status} ${all.message}`);
    const allData = all.json?.data || {};
    if (allData.campaign_id) campaignIds.push(allData.campaign_id);
    check('campaign id is a UUID', /^[0-9a-f-]{36}$/i.test(allData.campaign_id || ''), String(allData.campaign_id));
    check('one notification per targeted member', allData.notifications_created === allData.targeted,
      `${allData.notifications_created} / ${allData.targeted}`);
    check('all four fixtures are targeted', allData.targeted >= 4, String(allData.targeted));
    check('push attempted for both subscribed fixtures', allData.push?.configured === true && allData.push?.sent >= 2,
      JSON.stringify(allData.push));

    const [fixtureNotifs] = await conn.query(
      `SELECT recipient_id, title, type, url, campaign_id, actor_user_id
         FROM notifications WHERE campaign_id = ? AND recipient_id IN
         (${fixtureIds.map((n) => Number(n)).join(',')})`,
      [allData.campaign_id]
    );
    check('fixture members received the in-app notification', fixtureNotifs.length === 4, String(fixtureNotifs.length));
    check('notification type is admin_broadcast', fixtureNotifs.every((n) => n.type === 'admin_broadcast'));
    check('stored url matches the broadcast', fixtureNotifs.every((n) => n.url === '/notices'));
    check('actor recorded as the admin', fixtureNotifs.every((n) => Number(n.actor_user_id) === adminId));
    const [memberCampaignDelivery] = await conn.query(
      `SELECT status FROM push_deliveries WHERE campaign_id = ? AND user_id = ?`,
      [allData.campaign_id, memberId]
    );
    check('delivery row recorded for the subscribed member', memberCampaignDelivery[0]?.status === 'sent',
      JSON.stringify(memberCampaignDelivery));

    // ── D) Audience targeting ───────────────────────────────────────────
    section('D) Audience targeting');
    const byBatch = await call('POST', '/api/admin/push/broadcast', {
      token: authorityToken,
      body: { title: 'Batch 2011 call', message: 'Batch 2011 meetup.', audience_type: 'batches', batches: [2011] },
    });
    check('AUTHORITY can broadcast (201)', byBatch.status === 201, `status ${byBatch.status}`);
    if (byBatch.json?.data?.campaign_id) campaignIds.push(byBatch.json.data.campaign_id);
    const batchCampaign = byBatch.json?.data?.campaign_id;
    const [batchMember] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [batchCampaign, memberId]
    );
    const [batchAdmin] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [batchCampaign, adminId]
    );
    check('batch 2011 includes the 2011 member', batchMember[0].n === 1);
    check('batch 2011 excludes the 1999 admin', batchAdmin[0].n === 0);

    const byRole = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'Admins only', message: 'Admin sync.', audience_type: 'roles', roles: 'ADMIN' },
    });
    if (byRole.json?.data?.campaign_id) campaignIds.push(byRole.json.data.campaign_id);
    const roleCampaign = byRole.json?.data?.campaign_id;
    const [roleAdmin] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [roleCampaign, adminId]
    );
    const [roleMember] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [roleCampaign, memberId]
    );
    check('role ADMIN includes the admin', roleAdmin[0].n === 1);
    check('role ADMIN excludes the member', roleMember[0].n === 0);

    const byMembers = await call('POST', '/api/admin/push/broadcast', {
      token: adminToken,
      body: { title: 'Direct', message: 'Only you.', audience_type: 'members', user_ids: [member2Id] },
    });
    if (byMembers.json?.data?.campaign_id) campaignIds.push(byMembers.json.data.campaign_id);
    const memberCampaign = byMembers.json?.data?.campaign_id;
    const [member2Row] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [memberCampaign, member2Id]
    );
    const [otherRow] = await conn.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE campaign_id = ? AND recipient_id = ?`,
      [memberCampaign, memberId]
    );
    check('members audience reaches the selected user', member2Row[0].n === 1);
    check('members audience excludes everyone else', otherRow[0].n === 0);
    check('members audience counts exactly one', byMembers.json?.data?.targeted === 1,
      String(byMembers.json?.data?.targeted));

    // ── E) Delivery report + privacy ────────────────────────────────────
    section('E) Delivery report');
    const report = await call('GET', `/api/admin/push/deliveries?campaign_id=${campaignIds[0]}&limit=100`, { token: adminToken });
    check('report -> 200', report.status === 200, `status ${report.status}`);
    check('report totals count the sends', (report.json?.data?.totals?.sent || 0) >= 2,
      JSON.stringify(report.json?.data?.totals));
    const recent = report.json?.data?.recent || [];
    check('report lists the campaign deliveries', recent.length >= 2, String(recent.length));
    const rowKeys = Object.keys(recent[0] || {});
    check('no endpoint/key material in the report',
      !rowKeys.includes('endpoint') && !rowKeys.includes('p256dh') && !rowKeys.includes('auth')
      && !JSON.stringify(recent).includes('push.example.test'));
    const memberOnly = await call('GET', `/api/admin/push/deliveries?campaign_id=${campaignIds[0]}&status=expired`, { token: adminToken });
    check('status filter accepted', memberOnly.status === 200, `status ${memberOnly.status}`);
    const badCampaign = await call('GET', '/api/admin/push/deliveries?campaign_id=nope', { token: adminToken });
    check('invalid campaign_id refused (400)', badCampaign.status === 400, `status ${badCampaign.status}`);
    const memberReport = await call('GET', '/api/admin/push/deliveries', { token: memberToken });
    check('delivery report is admin-only (403)', memberReport.status === 403, `status ${memberReport.status}`);

    // ── F) Campaign listing ─────────────────────────────────────────────
    section('F) Campaign listing');
    const campaignsRes = await call('GET', '/api/admin/push/campaigns?limit=10', { token: adminToken });
    const listed = campaignsRes.json?.data?.campaigns || [];
    check('recent campaign includes ours', listed.some((c) => c.campaign_id === campaignIds[0]),
      JSON.stringify(listed.map((c) => c.campaign_id)));
  } finally {
    if (conn) {
      if (campaignIds.length) {
        const list = campaignIds.map((c) => `'${c}'`).join(',');
        await conn.query(`DELETE FROM push_deliveries WHERE campaign_id IN (${list})`);
        await conn.query(`DELETE FROM notifications WHERE campaign_id IN (${list})`);
      }
      if (fixtureIds.length) {
        const ids = `(${fixtureIds.map((n) => Number(n)).join(',')})`;
        await conn.query(`DELETE FROM push_subscriptions WHERE user_id IN ${ids}`);
        await conn.query(`DELETE FROM users WHERE user_id IN ${ids}`);
      }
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
  console.log(`PUSH BROADCAST TEST RESULT: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log(`\nFailures:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('pushBroadcastTest crashed:', err);
  process.exit(1);
});
