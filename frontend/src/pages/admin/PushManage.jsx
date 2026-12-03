import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client.js';
import {
  Button, Card, Input, Select, Textarea, Alert, Spinner, PageHeader, EmptyState,
} from '../../components/ui.jsx';

/**
 * Admin push management.
 *
 * Sending uses the Stage 3 broadcast API: one in-app notification per eligible
 * recipient (type admin_broadcast, grouped by campaign_id) plus a push attempt
 * for every active device. Delivery reports come from the same audit table the
 * push service writes, so this page never needs its own delivery logic.
 */

const ROLE_OPTIONS = ['MEMBER', 'ADMIN', 'AUTHORITY'];
const STATUSES = ['sent', 'failed', 'expired', 'skipped'];
const STATUS_STYLE = {
  sent: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-red-100 text-red-600',
  expired: 'bg-amber-100 text-amber-800',
  skipped: 'bg-mist text-ink-soft',
};

const parseBatches = (text) => [...new Set(
  String(text).split(/[\s,;]+/).map(Number).filter((n) => Number.isInteger(n))
)];

const fmtTime = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
};

const shortCampaign = (id) => (id ? `${String(id).slice(0, 8)}…` : 'Automatic');

export default function PushManage() {
  // ── compose ─────────────────────────────────────────────────────────────
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [url, setUrl] = useState('');
  const [audienceType, setAudienceType] = useState('all');
  const [batchesText, setBatchesText] = useState('');
  const [roles, setRoles] = useState(['MEMBER']);
  const [members, setMembers] = useState(null);
  const [membersError, setMembersError] = useState('');
  const [memberQuery, setMemberQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState([]);
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState(null);
  const [result, setResult] = useState(null);

  // ── delivery report ─────────────────────────────────────────────────────
  const [campaigns, setCampaigns] = useState([]);
  const [campaignId, setCampaignId] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [report, setReport] = useState(null);
  const [reportError, setReportError] = useState('');
  const [loadingReport, setLoadingReport] = useState(false);

  const loadReport = useCallback(async () => {
    setLoadingReport(true);
    setReportError('');
    try {
      const params = new URLSearchParams({ limit: '50' });
      if (campaignId) params.set('campaign_id', campaignId);
      if (statusFilter) params.set('status', statusFilter);
      const [deliveriesRes, campaignsRes] = await Promise.all([
        api.get(`/api/admin/push/deliveries?${params.toString()}`),
        api.get('/api/admin/push/campaigns?limit=20'),
      ]);
      setReport(deliveriesRes.data);
      setCampaigns(campaignsRes.data.campaigns || []);
    } catch (e) {
      setReportError(e.message || 'Could not load delivery reports.');
    } finally {
      setLoadingReport(false);
    }
  }, [campaignId, statusFilter]);

  useEffect(() => { loadReport(); }, [loadReport]);

  useEffect(() => {
    if (audienceType !== 'members' || members) return;
    api.get('/api/users')
      .then((r) => setMembers(r.data.users || []))
      .catch((e) => setMembersError(e.message || 'Could not load members.'));
  }, [audienceType, members]);

  const batchList = useMemo(() => parseBatches(batchesText), [batchesText]);
  const batchRangeError = batchList.some((n) => n < 1960 || n > 2100);

  const eligibleMembers = useMemo(
    () => (members || []).filter((u) => u.status === 'approved' && u.role !== 'VISITOR'),
    [members],
  );
  const visibleMembers = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    return eligibleMembers.filter((u) => !q
      || `${u.first_name} ${u.last_name} ${u.email} ${u.ssc_batch || ''}`.toLowerCase().includes(q));
  }, [eligibleMembers, memberQuery]);

  const audienceSummary = audienceType === 'all'
    ? 'all eligible members'
    : audienceType === 'batches'
      ? `SSC batch${batchList.length === 1 ? '' : 'es'} ${batchList.join(', ') || '(none selected)'}`
      : audienceType === 'roles'
        ? `roles ${roles.join(', ') || '(none selected)'}`
        : `${selectedIds.length} selected member${selectedIds.length === 1 ? '' : 's'}`;

  const audienceReady = audienceType === 'all'
    || (audienceType === 'batches' && batchList.length > 0 && !batchRangeError)
    || (audienceType === 'roles' && roles.length > 0)
    || (audienceType === 'members' && selectedIds.length > 0);

  const toggleRole = (role) => setRoles((prev) => (
    prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]
  ));

  const toggleMember = (id) => setSelectedIds((prev) => (
    prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
  ));

  const send = async (e) => {
    e.preventDefault();
    if (!title.trim() || !message.trim()) {
      setMsg({ kind: 'error', text: 'Title and message are required.' });
      return;
    }
    if (!audienceReady) {
      setMsg({ kind: 'error', text: 'Select a valid audience before sending.' });
      return;
    }
    const payload = {
      title: title.trim(),
      message: message.trim(),
      audience_type: audienceType,
    };
    if (url.trim()) payload.url = url.trim();
    if (audienceType === 'batches') payload.batches = batchList;
    if (audienceType === 'roles') payload.roles = roles;
    if (audienceType === 'members') payload.user_ids = selectedIds;

    if (!window.confirm(`Send this broadcast to ${audienceSummary}? It cannot be undone.`)) return;

    setSending(true); setMsg(null); setResult(null);
    try {
      const res = await api.post('/api/admin/push/broadcast', payload);
      setResult(res.data || null);
      setMsg({ kind: 'success', text: res.message || 'Broadcast created.' });
      await loadReport();
    } catch (err) {
      setMsg({ kind: 'error', text: err.message || 'Could not send the broadcast.' });
    } finally {
      setSending(false);
    }
  };

  const push = result?.push || null;

  return (
    <div>
      <PageHeader
        title="Push Notifications"
        subtitle="Send a broadcast to eligible members and review delivery results. Automatic notifications are delivered through the same push channel."
      />

      <Card>
        <h2 className="mb-3 font-bold text-ink">Compose broadcast</h2>
        {msg && <div className="mb-3"><Alert kind={msg.kind}>{msg.text}</Alert></div>}
        {result && (
          <div className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            <div>
              <b>{result.notifications_created}</b> in-app notification{result.notifications_created === 1 ? '' : 's'} created
              for <b>{result.targeted}</b> eligible member{result.targeted === 1 ? '' : 's'}
              {' '}· campaign <span className="font-mono text-xs">{shortCampaign(result.campaign_id)}</span>
            </div>
            <div className="mt-1">
              Push: {push ? `${push.sent} sent · ${push.failed} failed · ${push.expired} expired · ${push.skipped} skipped` : '—'}
              {push && push.configured === false
                ? ' — push is not configured on this server, so only in-app notifications were created.'
                : ''}
              {push && push.dry_run ? ' (dry-run mode)' : ''}
            </div>
            {result.targeted === 0 && (
              <div className="mt-1 font-semibold">No eligible members matched this audience.</div>
            )}
          </div>
        )}

        <form onSubmit={send} className="grid gap-3">
          <Input
            label="Title *"
            maxLength={150}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Annual general meeting on 20 December"
          />
          <Textarea
            label="Message *"
            maxLength={500}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Short message shown in the notification."
          />
          <Input
            label="Open when tapped (optional)"
            maxLength={500}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="/notices or https://example.com/page"
          />
          <p className="-mt-2 text-xs text-ink-soft">
            Leave empty to open the in-app Notifications page. Only app paths starting with / or https:// links are allowed.
          </p>

          <Select label="Audience *" value={audienceType} onChange={(e) => setAudienceType(e.target.value)}>
            <option value="all">All eligible members</option>
            <option value="batches">Selected SSC batches</option>
            <option value="roles">Selected roles</option>
            <option value="members">Selected members</option>
          </Select>

          {audienceType === 'batches' && (
            <div>
              <Input
                label="SSC batches (comma-separated) *"
                value={batchesText}
                onChange={(e) => setBatchesText(e.target.value)}
                placeholder="2010, 2011, 2012"
              />
              <p className={`mt-1 text-xs ${batchRangeError ? 'text-red-500' : 'text-ink-soft'}`}>
                {batchRangeError
                  ? 'Batches must be between 1960 and 2100.'
                  : 'Only approved, active members whose profile SSC batch matches are included.'}
              </p>
            </div>
          )}

          {audienceType === 'roles' && (
            <div>
              <span className="mb-1 block text-sm font-medium text-ink">Roles *</span>
              <div className="flex flex-wrap gap-4">
                {ROLE_OPTIONS.map((role) => (
                  <label key={role} className="inline-flex items-center gap-2 text-sm text-ink">
                    <input type="checkbox" checked={roles.includes(role)} onChange={() => toggleRole(role)} />
                    {role}
                  </label>
                ))}
              </div>
              <p className="mt-1 text-xs text-ink-soft">
                Admins and Authority are members too, so all three roles are selectable.
              </p>
            </div>
          )}

          {audienceType === 'members' && (
            <div>
              <Input
                label="Search members"
                value={memberQuery}
                onChange={(e) => setMemberQuery(e.target.value)}
                placeholder="Name, email or SSC batch"
              />
              {membersError && <div className="mt-2"><Alert kind="error">{membersError}</Alert></div>}
              {!members && !membersError && <p className="mt-2 text-sm text-ink-soft">Loading members…</p>}
              {members && (
                <>
                  <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-line">
                    {visibleMembers.length === 0 && (
                      <p className="p-3 text-sm text-ink-soft">No approved members match this search.</p>
                    )}
                    {visibleMembers.slice(0, 100).map((u) => (
                      <label
                        key={u.user_id}
                        className="flex cursor-pointer items-center gap-3 border-b border-line/60 px-3 py-2 text-sm last:border-b-0 hover:bg-mint/50"
                      >
                        <input type="checkbox" checked={selectedIds.includes(u.user_id)} onChange={() => toggleMember(u.user_id)} />
                        <span className="font-medium text-ink">{u.first_name} {u.last_name}</span>
                        <span className="text-xs text-ink-soft">{u.role}{u.ssc_batch ? ` · batch ${u.ssc_batch}` : ''}</span>
                      </label>
                    ))}
                  </div>
                  <p className="mt-1 text-xs text-ink-soft">
                    {selectedIds.length} selected
                    {visibleMembers.length > 100 ? ` · showing first 100 of ${visibleMembers.length} matches — refine the search` : ''}
                  </p>
                </>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={sending || !audienceReady}>
              {sending ? 'Sending…' : 'Send broadcast'}
            </Button>
            <span className="text-xs text-ink-soft">Audience: {audienceSummary}</span>
          </div>
        </form>
      </Card>

      <Card className="mt-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-bold text-ink">Delivery report</h2>
            <p className="text-xs text-ink-soft">
              One row per device delivery attempt. Expired devices are deactivated automatically.
            </p>
          </div>
          <Button variant="outline" onClick={loadReport} disabled={loadingReport}>
            {loadingReport ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>

        <div className="mb-3 grid gap-2 sm:grid-cols-4">
          {STATUSES.map((status) => (
            <div key={status} className="rounded-lg bg-mint p-2.5 text-center">
              <div className="text-xl font-black text-ink">{report?.totals?.[status] ?? 0}</div>
              <div className="text-[11px] uppercase tracking-wide text-ink-soft">{status}</div>
            </div>
          ))}
        </div>

        <div className="mb-3 grid gap-2 sm:grid-cols-2">
          <Select label="Campaign" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
            <option value="">All deliveries</option>
            {campaigns.map((c) => (
              <option key={c.campaign_id} value={c.campaign_id}>
                {shortCampaign(c.campaign_id)} · {c.deliveries} deliveries · {fmtTime(c.last_at)}
              </option>
            ))}
          </Select>
          <Select label="Status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">Any status</option>
            {STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
          </Select>
        </div>

        {reportError && <Alert kind="error">{reportError}</Alert>}
        {!report && !reportError && <Spinner />}
        {report && report.recent.length === 0 && (
          <EmptyState
            title="No push deliveries recorded yet."
            hint="Deliveries appear once a broadcast or automatic notification is sent to a device with push enabled."
          />
        )}
        {report && report.recent.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b bg-mint text-left text-xs uppercase text-ink-soft">
                  <th className="px-3 py-2">Recipient</th>
                  <th className="px-3 py-2">Notification</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">HTTP</th>
                  <th className="px-3 py-2">Campaign</th>
                  <th className="px-3 py-2">Time</th>
                </tr>
              </thead>
              <tbody>
                {report.recent.map((d) => (
                  <tr key={d.delivery_id} className="border-b border-line/60 last:border-b-0">
                    <td className="px-3 py-2 text-ink">
                      {d.first_name || d.last_name
                        ? `${d.first_name || ''} ${d.last_name || ''}`.trim()
                        : `User #${d.user_id ?? '—'}`}
                    </td>
                    <td className="max-w-[18rem] px-3 py-2 text-ink-soft">
                      <div className="truncate" title={d.title || ''}>{d.title || '—'}</div>
                      {d.error_code && <div className="text-xs text-red-500">{d.error_code}</div>}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_STYLE[d.status] || 'bg-mist text-ink-soft'}`}>
                        {d.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-ink-soft">{d.http_status ?? '—'}</td>
                    <td className="px-3 py-2 font-mono text-xs text-ink-soft">{shortCampaign(d.campaign_id)}</td>
                    <td className="px-3 py-2 text-xs text-ink-soft">{fmtTime(d.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
