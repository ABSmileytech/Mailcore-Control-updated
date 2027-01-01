import { useEffect, useState, type FormEvent } from 'react';
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser, LicenceRow, SubscriptionPlan, TenantRow } from '../types/admin.ts';
import {
  ConfirmModal,
  ErrorBanner,
  NoticeBanner,
  StatusText,
  TableSkeleton,
  formatDate,
  formatDateTime,
} from './StatusText.tsx';

interface TenantDetailPayload {
  tenant: TenantRow;
  plan: SubscriptionPlan | null;
  licences: LicenceRow[];
  entitlements: Array<{
    id: number;
    version: number;
    planCode: string;
    maxUsers: number;
    maxPrimaryMailboxes: number;
    maxConnectedAccounts: number;
    maxTotalMailboxes: number;
    storageLimitMb: number;
    status: string;
    signature: string;
    issuedAt: string;
    syncedToClientAt: string | null;
  }>;
  auditLogs: Array<{ id: number; action: string; adminEmail: string; result: string; createdAt: string }>;
}

export function TenantsPage({ currentAdmin }: { currentAdmin: AdminUser }) {
  const canWrite = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('tenants.write');
  const canSuspend = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('tenants.suspend');
  const canSync = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('integrations.manage');
  const canWriteLicences = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('licences.write');

  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    tenantId: '',
    organizationName: '',
    primaryDomain: '',
    contactEmail: '',
    planCode: 'free',
  });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TenantDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [confirmAction, setConfirmAction] = useState<{
    type: 'suspend' | 'reactivate';
    tenant: TenantRow;
  } | null>(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [syncingTenantId, setSyncingTenantId] = useState<string | null>(null);
  const [syncingLicenceId, setSyncingLicenceId] = useState<number | null>(null);

  async function loadTenants(query = search, filter = statusFilter) {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (query.trim()) qs.set('search', query.trim());
      if (filter !== 'all') qs.set('status', filter);
      const [tRes, pRes] = await Promise.all([
        apiRequest<{ tenants: TenantRow[] }>(`/api/admin/tenants?${qs.toString()}`),
        apiRequest<{ plans: SubscriptionPlan[] }>('/api/admin/plans'),
      ]);
      setTenants(tRes.tenants);
      setPlans(pRes.plans);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load tenants.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTenants('', 'all');
  }, []);

  async function openDetail(tenantId: string) {
    setSelectedId(tenantId);
    setDetailLoading(true);
    try {
      const res = await apiRequest<TenantDetailPayload>(`/api/admin/tenants/${encodeURIComponent(tenantId)}`);
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load tenant details.');
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleCreateTenant(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await apiRequest<{ tenant: TenantRow; clientSync?: { ok: boolean; queued: boolean; error?: string } }>('/api/admin/tenants', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: form.tenantId.trim() || undefined,
          organizationName: form.organizationName,
          primaryDomain: form.primaryDomain,
          contactEmail: form.contactEmail,
          planCode: form.planCode,
        }),
      });
      setNotice(
        `Tenant ${res.tenant.tenantId} provisioned with active licence & signed entitlement.${
          res.clientSync?.ok
            ? ' Synced live to MailHarbor.'
            : res.clientSync?.queued
              ? ` Outbound client sync queued (${res.clientSync.error || 'client API unavailable'}).`
              : res.clientSync?.error
                ? ` Sync pending: ${res.clientSync.error}`
                : ''
        }`,
      );
      setShowCreate(false);
      setForm({ tenantId: '', organizationName: '', primaryDomain: '', contactEmail: '', planCode: 'free' });
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to provision tenant.');
    } finally {
      setCreating(false);
    }
  }

  async function executeStatusAction() {
    if (!confirmAction) return;
    setActionBusy(true);
    setError(null);
    try {
      const { type, tenant } = confirmAction;
      if (type === 'suspend') {
        if (suspendReason.trim().length < 3) {
          setError('Provide a suspension reason of at least 3 characters.');
          setActionBusy(false);
          return;
        }
        const res = await apiRequest<{ clientSync?: { queued: boolean } }>(
          `/api/admin/tenants/${encodeURIComponent(tenant.tenantId)}/suspend`,
          {
            method: 'POST',
            body: JSON.stringify({ reason: suspendReason.trim() }),
          },
        );
        setNotice(
          `Tenant ${tenant.organizationName} suspended. Customer data and mailbox contents are preserved.${
            res.clientSync?.queued ? ' Signed status update queued for client delivery.' : ''
          }`,
        );
      } else {
        const res = await apiRequest<{ clientSync?: { queued: boolean } }>(
          `/api/admin/tenants/${encodeURIComponent(tenant.tenantId)}/reactivate`,
          { method: 'POST' },
        );
        setNotice(
          `Tenant ${tenant.organizationName} reactivated.${
            res.clientSync?.queued ? ' Signed reactivation update queued for client delivery.' : ''
          }`,
        );
      }
      setConfirmAction(null);
      setSuspendReason('');
      await loadTenants();
      if (selectedId === tenant.tenantId) {
        await openDetail(tenant.tenantId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update tenant status.');
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSyncUsage(tenantId: string) {
    setSyncingTenantId(tenantId);
    setError(null);
    try {
      const res = await apiRequest<{
        tenant: TenantRow;
        result: { ok: boolean; autoProvisioned?: boolean; error?: string };
        entitlementSync?: { ok: boolean; queued: boolean; autoProvisioned?: boolean; error?: string } | null;
      }>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/sync`, { method: 'POST' });

      const parts: string[] = [];
      if (res.result.autoProvisioned || res.entitlementSync?.autoProvisioned) {
        parts.push('Tenant auto-provisioned on MailHarbor.');
      }
      if (res.result.ok) {
        parts.push('Tenant details & usage refreshed from client API.');
      } else {
        parts.push(res.result.error || 'Client API unavailable for usage pull.');
      }
      if (res.entitlementSync?.ok) {
        parts.push('Latest plan limits & licence synced live.');
      } else if (res.entitlementSync?.queued) {
        parts.push('Plan limits & licence queued for client delivery.');
      }

      if (res.result.ok || res.entitlementSync?.ok || res.entitlementSync?.queued) {
        setNotice(`${tenantId}: ${parts.join(' ')}`);
      } else {
        setError(parts.join(' '));
      }

      await loadTenants();
      if (selectedId === tenantId) {
        await openDetail(tenantId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tenant sync failed.');
    } finally {
      setSyncingTenantId(null);
    }
  }

  async function handleSyncTenantLicence(licence: LicenceRow) {
    setSyncingLicenceId(licence.id);
    setError(null);
    try {
      const res = await apiRequest<{
        valid: boolean;
        signatureVerified: boolean;
        clientSync?: { ok: boolean; queued: boolean; error?: string };
      }>(`/api/admin/licences/${licence.id}/sync`, { method: 'POST' });
      const delivery = res.clientSync?.ok
        ? 'Synced live to tenant account.'
        : res.clientSync?.queued
          ? 'Queued for client delivery.'
          : res.clientSync?.error || 'Client sync incomplete.';
      setNotice(
        `Licence ${licence.licenceKey} checked (${res.valid ? 'Valid' : 'Invalid/Expired'}, HMAC ${
          res.signatureVerified ? 'OK' : 'mismatch'
        }). ${delivery}`,
      );
      await loadTenants();
      if (selectedId === licence.tenantId) {
        await openDetail(licence.tenantId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync licence.');
    } finally {
      setSyncingLicenceId(null);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Tenant Management</h1>
          <p className="mt-1 text-sm text-slate-500">
            Registry of all organizations, unique tenant IDs, subscription entitlements, mailbox counts, and access status.
          </p>
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Provision Tenant
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              const val = e.target.value;
              setSearch(val);
              void loadTenants(val, statusFilter);
            }}
            placeholder="Search by tenant ID, domain, org, or email"
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          />
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 shrink-0 overflow-x-auto">
          {['all', 'active', 'suspended', 'grace_period'].map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setStatusFilter(key);
                void loadTenants(search, key);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                statusFilter === key
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {key === 'all' ? 'All Tenants' : key === 'grace_period' ? 'Grace Period' : key.charAt(0).toUpperCase() + key.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Tenant Table */}
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {loading ? (
          <TableSkeleton rows={5} cols={6} />
        ) : tenants.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-semibold text-slate-900">No tenants match your criteria</p>
            <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">
              New customer registrations on the client webmail backend automatically provision records here via the signed `/api/v1/platform/tenants` API.
            </p>
            {canWrite && (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
              >
                Provision First Tenant
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Tenant / Domain</th>
                  <th className="px-4 py-3 font-medium">Subscription</th>
                  <th className="px-4 py-3 font-medium text-right">Users</th>
                  <th className="px-4 py-3 font-medium text-right">Mailboxes</th>
                  <th className="px-4 py-3 font-medium">Registered</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tenants.map((t) => (
                  <tr key={t.tenantId} className="hover:bg-slate-50/70">
                    <td className="px-5 py-3">
                      <button
                        type="button"
                        onClick={() => openDetail(t.tenantId)}
                        className="text-left group"
                      >
                        <div className="font-medium text-slate-900 group-hover:text-blue-700">{t.organizationName}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {t.tenantId} · {t.primaryDomain}
                        </div>
                      </button>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-800">{t.planName}</div>
                      <div className="text-[11px] text-slate-500">
                        {t.source === 'client_api' ? 'Client API' : 'Local registry'}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-800">
                      {t.userCount}/{t.maxUsers || '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-800">
                      {t.primaryMailboxCount + t.connectedMailboxCount}/{t.maxTotalMailboxes || '—'}
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-slate-600">
                      {formatDate(t.registeredAt)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusText status={t.status} />
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => openDetail(t.tenantId)}
                          className="text-xs font-medium text-blue-700 hover:text-blue-900 whitespace-nowrap"
                        >
                          Details
                        </button>
                        {canSync && (
                          <button
                            type="button"
                            disabled={syncingTenantId === t.tenantId}
                            onClick={() => handleSyncUsage(t.tenantId)}
                            className="text-xs font-medium text-indigo-700 hover:text-indigo-900 disabled:opacity-50 whitespace-nowrap"
                          >
                            {syncingTenantId === t.tenantId ? 'Syncing…' : 'Sync'}
                          </button>
                        )}
                        {canSuspend && t.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => {
                              setSuspendReason('');
                              setConfirmAction({ type: 'suspend', tenant: t });
                            }}
                            className="text-xs font-medium text-red-700 hover:text-red-900 whitespace-nowrap"
                          >
                            Suspend
                          </button>
                        )}
                        {canSuspend && t.status === 'suspended' && (
                          <button
                            type="button"
                            onClick={() => setConfirmAction({ type: 'reactivate', tenant: t })}
                            className="text-xs font-medium text-emerald-700 hover:text-emerald-900 whitespace-nowrap"
                          >
                            Reactivate
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Provision Tenant Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <form
            onSubmit={handleCreateTenant}
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4"
          >
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Provision New Tenant</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Creates a unique registry record, assigns the selected plan, and signs an active licence and entitlement.
                </p>
              </div>
              <button type="button" onClick={() => setShowCreate(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Organization name</label>
                <input
                  required
                  value={form.organizationName}
                  onChange={(e) => setForm({ ...form, organizationName: e.target.value })}
                  placeholder="Acme Logistics Ltd"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Primary domain</label>
                <input
                  required
                  value={form.primaryDomain}
                  onChange={(e) => setForm({ ...form, primaryDomain: e.target.value })}
                  placeholder="acmelogistics.com"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Primary contact email</label>
                <input
                  required
                  type="email"
                  value={form.contactEmail}
                  onChange={(e) => setForm({ ...form, contactEmail: e.target.value })}
                  placeholder="owner@acmelogistics.com"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Tenant ID (optional)</label>
                <input
                  value={form.tenantId}
                  onChange={(e) => setForm({ ...form, tenantId: e.target.value })}
                  placeholder="Auto-generated if empty"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Initial plan</label>
                <select
                  value={form.planCode}
                  onChange={(e) => setForm({ ...form, planCode: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                >
                  {plans.map((p) => (
                    <option key={p.code} value={p.code}>
                      {p.name} ({p.code === 'enterprise' ? 'Unlimited / custom' : `${p.maxTotalMailboxes} mailboxes max`})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {creating ? 'Provisioning…' : 'Provision Tenant'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Tenant Detail Slide-Over */}
      {selectedId && (
        <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/35 backdrop-blur-[1px]">
          <div className="w-full max-w-2xl bg-white h-full overflow-y-auto border-l border-slate-200 p-6 shadow-xl">
            <div className="flex items-start justify-between border-b border-slate-200 pb-4">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">
                  {detail?.tenant.organizationName || 'Loading tenant…'}
                </h2>
                <p className="font-mono text-xs text-slate-500 mt-0.5">{selectedId}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setDetail(null);
                }}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            {detailLoading || !detail ? (
              <div className="py-10">
                <TableSkeleton rows={5} cols={3} />
              </div>
            ) : (
              <div className="mt-6 space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-4 text-xs">
                    <StatusText status={detail.tenant.status} />
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-600">{detail.plan?.name || 'No plan'}</span>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-500">Registered {formatDateTime(detail.tenant.registeredAt)}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {canSync && (
                      <button
                        type="button"
                        disabled={syncingTenantId === detail.tenant.tenantId}
                        onClick={() => handleSyncUsage(detail.tenant.tenantId)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${syncingTenantId === detail.tenant.tenantId ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        {syncingTenantId === detail.tenant.tenantId ? 'Syncing…' : 'Sync Details'}
                      </button>
                    )}
                  </div>
                </div>

                {detail.tenant.suspensionReason && (
                  <ErrorBanner message={`Suspension reason: ${detail.tenant.suspensionReason}. Customer email data and external mailboxes remain preserved.`} />
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-y border-slate-200 py-4 text-xs">
                  <div>
                    <div className="text-slate-500">Users</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-slate-900">
                      {detail.tenant.userCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Primary mailbox</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-slate-900">
                      {detail.tenant.primaryMailboxCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Connected accounts</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-slate-900">
                      {detail.tenant.connectedMailboxCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Storage used</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-slate-900">
                      {detail.tenant.storageUsedMb} MB
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Active Licence</h3>
                  {detail.licences[0] ? (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="space-y-1">
                        <div className="font-mono font-semibold text-slate-900">{detail.licences[0].licenceKey}</div>
                        <div className="flex flex-wrap items-center gap-2 text-slate-500">
                          <StatusText status={detail.licences[0].status} />
                          <span>·</span>
                          <span>
                            {detail.licences[0].expiresAt
                              ? `Expires ${formatDate(detail.licences[0].expiresAt)}`
                              : 'No expiration'}
                          </span>
                        </div>
                      </div>
                      {canWriteLicences && (
                        <button
                          type="button"
                          disabled={syncingLicenceId === detail.licences[0].id}
                          onClick={() => handleSyncTenantLicence(detail.licences[0])}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${syncingLicenceId === detail.licences[0].id ? 'animate-spin' : ''}`}
                            aria-hidden="true"
                          />
                          {syncingLicenceId === detail.licences[0].id ? 'Syncing…' : 'Sync Licence'}
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">No licence issued yet.</p>
                  )}
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Latest Signed Entitlement</h3>
                  {detail.entitlements[0] ? (
                    <div className="rounded-lg bg-slate-900 p-4 text-xs font-mono text-slate-200 overflow-x-auto">
                      <pre>{JSON.stringify(detail.entitlements[0], null, 2)}</pre>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">No entitlement issued yet.</p>
                  )}
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Tenant Audit Trail</h3>
                  {detail.auditLogs.length === 0 ? (
                    <p className="text-xs text-slate-500">No audit records linked to this tenant ID.</p>
                  ) : (
                    <div className="divide-y divide-slate-100 border-t border-slate-200 text-xs">
                      {detail.auditLogs.map((a) => (
                        <div key={a.id} className="flex items-center justify-between py-2.5">
                          <div>
                            <span className="font-medium text-slate-900">{a.action}</span>
                            <span className="text-slate-500"> · {a.adminEmail}</span>
                          </div>
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums">{formatDateTime(a.createdAt)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Confirmation Modal for Suspend / Reactivate */}
      <ConfirmModal
        open={Boolean(confirmAction)}
        title={
          confirmAction?.type === 'suspend'
            ? `Suspend ${confirmAction.tenant.organizationName}?`
            : `Reactivate ${confirmAction?.tenant.organizationName}?`
        }
        description={
          confirmAction?.type === 'suspend'
            ? 'Suspending sends a signed status update to the client webmail API and restricts service access. Customer email contents and external mailbox configurations are never deleted.'
            : 'Reactivating sends a signed status update restoring permitted service access according to the tenant entitlement.'
        }
        confirmLabel={confirmAction?.type === 'suspend' ? 'Confirm Suspension' : 'Confirm Reactivation'}
        destructive={confirmAction?.type === 'suspend'}
        busy={actionBusy}
        onCancel={() => setConfirmAction(null)}
        onConfirm={executeStatusAction}
      >
        {confirmAction?.type === 'suspend' && (
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Suspension reason (recorded in audit log)</label>
            <textarea
              rows={3}
              required
              value={suspendReason}
              onChange={(e) => setSuspendReason(e.target.value)}
              placeholder="e.g. Security investigation requested by tenant administrator"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-red-600 focus:outline-none"
            />
          </div>
        )}
      </ConfirmModal>
    </div>
  );
}
