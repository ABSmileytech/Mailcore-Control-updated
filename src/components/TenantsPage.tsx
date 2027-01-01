import { useEffect, useState, type FormEvent } from 'react';
import { Copy, Eye, EyeOff, KeyRound, Link2, Mail, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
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
    password: '',
    sendPasswordResetLink: false,
  });
  const [showPassword, setShowPassword] = useState(false);
  const [copiedPassword, setCopiedPassword] = useState(false);
  const [sendingResetFor, setSendingResetFor] = useState<string | null>(null);
  const [lastResetLink, setLastResetLink] = useState<{ tenantId: string; email: string; url: string } | null>(null);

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
  const [syncingFromMailharbor, setSyncingFromMailharbor] = useState(false);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linkForm, setLinkForm] = useState({
    tenantId: '',
    organizationName: '',
    primaryDomain: '',
    contactEmail: '',
    planCode: 'free',
  });
  const [showClearModal, setShowClearModal] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TenantRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [selectedTenantIds, setSelectedTenantIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirm, setBulkConfirm] = useState<'suspend' | 'reactivate' | 'delete' | null>(null);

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
      setSelectedTenantIds((prev) => prev.filter((id) => tRes.tenants.some((t) => t.tenantId === id)));
      setPlans(pRes.plans);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load tenants.');
    } finally {
      setLoading(false);
    }
  }

  const allTenantsSelected = tenants.length > 0 && selectedTenantIds.length === tenants.length;
  const someTenantsSelected = selectedTenantIds.length > 0 && selectedTenantIds.length < tenants.length;

  function toggleSelectAllTenants() {
    if (allTenantsSelected) setSelectedTenantIds([]);
    else setSelectedTenantIds(tenants.map((t) => t.tenantId));
  }

  function toggleSelectTenant(tenantId: string) {
    setSelectedTenantIds((prev) =>
      prev.includes(tenantId) ? prev.filter((id) => id !== tenantId) : [...prev, tenantId],
    );
  }

  async function handleBulkSyncTenants() {
    if (selectedTenantIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const id of selectedTenantIds) {
        try {
          await apiRequest(`/api/admin/tenants/${encodeURIComponent(id)}/sync`, { method: 'POST' });
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      setNotice(
        `Synced ${okCount} selected tenant(s)${failCount > 0 ? ` (${failCount} failed)` : ''}.`,
      );
      await loadTenants();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkTenantConfirm() {
    if (!bulkConfirm || selectedTenantIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const id of selectedTenantIds) {
        try {
          if (bulkConfirm === 'suspend') {
            await apiRequest(`/api/admin/tenants/${encodeURIComponent(id)}/suspend`, {
              method: 'POST',
              body: JSON.stringify({ reason: 'Bulk suspension by administrator' }),
            });
          } else if (bulkConfirm === 'reactivate') {
            await apiRequest(`/api/admin/tenants/${encodeURIComponent(id)}/reactivate`, {
              method: 'POST',
            });
          } else {
            await apiRequest(`/api/admin/tenants/${encodeURIComponent(id)}`, {
              method: 'DELETE',
            });
          }
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      if (bulkConfirm === 'delete' && selectedId && selectedTenantIds.includes(selectedId)) {
        setSelectedId(null);
        setDetail(null);
      }
      const verb = bulkConfirm === 'suspend' ? 'Suspended' : bulkConfirm === 'reactivate' ? 'Reactivated' : 'Removed';
      setNotice(
        `${verb} ${okCount} tenant(s)${failCount > 0 ? ` (${failCount} failed)` : ''}.`,
      );
      setSelectedTenantIds([]);
      setBulkConfirm(null);
      await loadTenants();
    } finally {
      setBulkBusy(false);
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

  function generateSecurePassword(length = 16): string {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const digits = '23456789';
    const symbols = '!@#$%^&*-_+=';
    const all = upper + lower + digits + symbols;
    const buf = new Uint32Array(length);
    window.crypto.getRandomValues(buf);
    const chars = [
      upper[buf[0] % upper.length],
      lower[buf[1] % lower.length],
      digits[buf[2] % digits.length],
      symbols[buf[3] % symbols.length],
    ];
    for (let i = 4; i < length; i++) {
      chars.push(all[buf[i] % all.length]);
    }
    const shuffleBuf = new Uint32Array(chars.length);
    window.crypto.getRandomValues(shuffleBuf);
    for (let i = chars.length - 1; i > 0; i--) {
      const j = shuffleBuf[i] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
  }

  async function handleCopyText(text: string, markPassword = false) {
    try {
      await navigator.clipboard.writeText(text);
      if (markPassword) {
        setCopiedPassword(true);
        setTimeout(() => setCopiedPassword(false), 1800);
      } else {
        setNotice('Password setup link copied to clipboard.');
      }
    } catch {
      setError('Unable to copy automatically — please copy the value manually.');
    }
  }

  async function handleCreateTenant(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setLastResetLink(null);
    try {
      const trimmedPassword = form.password.trim();
      const res = await apiRequest<{
        tenant: TenantRow;
        clientSync?: { ok: boolean; queued: boolean; error?: string };
        passwordReset?: { ok: boolean; resetUrl?: string | null; sent?: boolean; error?: string } | null;
      }>('/api/admin/tenants', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: form.tenantId.trim() || undefined,
          organizationName: form.organizationName,
          primaryDomain: form.primaryDomain,
          contactEmail: form.contactEmail,
          planCode: form.planCode,
          password: trimmedPassword || undefined,
          sendPasswordResetLink: form.sendPasswordResetLink || undefined,
        }),
      });
      const resetNote = res.passwordReset
        ? res.passwordReset.ok
          ? res.passwordReset.resetUrl
            ? ' Password setup link generated.'
            : ' Password reset link sent.'
          : ` Password reset link failed (${res.passwordReset.error || 'upstream error'}).`
        : '';
      if (res.passwordReset?.resetUrl) {
        setLastResetLink({
          tenantId: res.tenant.tenantId,
          email: res.tenant.contactEmail,
          url: res.passwordReset.resetUrl,
        });
      }
      setNotice(
        `Tenant ${res.tenant.tenantId} provisioned with active licence & signed entitlement.${
          res.clientSync?.ok
            ? ' Synced live to MailHarbor.'
            : res.clientSync?.queued
              ? ` Outbound client sync queued (${res.clientSync.error || 'client API unavailable'}).`
              : res.clientSync?.error
                ? ` Sync pending: ${res.clientSync.error}`
                : ''
        }${resetNote}`,
      );
      setShowCreate(false);
      setShowPassword(false);
      setForm({
        tenantId: '',
        organizationName: '',
        primaryDomain: '',
        contactEmail: '',
        planCode: 'free',
        password: '',
        sendPasswordResetLink: false,
      });
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to provision tenant.');
    } finally {
      setCreating(false);
    }
  }

  async function handleSendPasswordReset(tenant: TenantRow) {
    setSendingResetFor(tenant.tenantId);
    setError(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        email: string;
        resetUrl?: string | null;
        message?: string;
        error?: string;
      }>(`/api/admin/tenants/${encodeURIComponent(tenant.tenantId)}/password-reset-link`, {
        method: 'POST',
      });
      if (res.resetUrl) {
        setLastResetLink({ tenantId: tenant.tenantId, email: res.email, url: res.resetUrl });
      }
      setNotice(res.message || `Password reset link sent to ${res.email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send password reset link.');
    } finally {
      setSendingResetFor(null);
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

  async function handleSyncFromMailharbor() {
    setSyncingFromMailharbor(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        listEndpointSupported: boolean;
        total?: number;
        createdCount?: number;
        updatedCount?: number;
        linkedCount?: number;
        error?: string;
      }>('/api/admin/tenants/sync-from-mailharbor', { method: 'POST' });

      if (!res.ok) {
        if (res.error) {
          setError(res.error);
        } else {
          setError('Unable to sync tenants from MailHarbor.');
        }
        return;
      }

      const extraNote = !res.listEndpointSupported && res.error ? ` ${res.error}` : '';
      setNotice(
        res.listEndpointSupported
          ? `Synced ${res.total ?? 0} tenant(s) from MailHarbor (${res.createdCount ?? 0} imported, ${
              res.updatedCount ?? 0
            } updated, ${res.linkedCount ?? 0} licence(s) pushed back live).`
          : `Synced ${res.updatedCount ?? 0} of ${res.total ?? 0} registered tenant(s) with MailHarbor.${extraNote}`,
      );
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync tenants from MailHarbor.');
    } finally {
      setSyncingFromMailharbor(false);
    }
  }

  async function handleLinkMailharborTenant(e: FormEvent) {
    e.preventDefault();
    setLinking(true);
    setError(null);
    try {
      const res = await apiRequest<{
        created: boolean;
        tenant: TenantRow;
        licence?: LicenceRow | null;
        clientSync?: { ok: boolean; queued: boolean; error?: string } | null;
      }>('/api/admin/tenants/link-mailharbor', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: linkForm.tenantId.trim(),
          organizationName: linkForm.organizationName.trim() || undefined,
          primaryDomain: linkForm.primaryDomain.trim() || undefined,
          contactEmail: linkForm.contactEmail.trim() || undefined,
          planCode: linkForm.planCode,
        }),
      });
      const licenceNote = res.licence?.licenceKey ? ` Licence ${res.licence.licenceKey} assigned.` : '';
      const pushNote = res.clientSync?.ok
        ? ' Synced live back to MailHarbor.'
        : res.clientSync?.queued
          ? ` Outbound link queued (${res.clientSync.error || 'will retry automatically'}).`
          : '';
      setNotice(
        `Tenant ${res.tenant.tenantId} ${res.created ? 'imported' : 're-linked'} from MailHarbor.${licenceNote}${pushNote}`,
      );
      setShowLinkModal(false);
      setLinkForm({ tenantId: '', organizationName: '', primaryDomain: '', contactEmail: '', planCode: 'free' });
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to link MailHarbor tenant.');
    } finally {
      setLinking(false);
    }
  }

  async function handleClearAllTenants() {
    setClearing(true);
    setError(null);
    try {
      const res = await apiRequest<{ deletedCount: number; clearedSyncQueue: number }>('/api/admin/tenants/clear', {
        method: 'POST',
      });
      setNotice(
        `Cleared ${res.deletedCount} tenant(s) and ${res.clearedSyncQueue} queued sync item(s) from Mailcore Control's local registry. MailHarbor data was not touched.`,
      );
      setShowClearModal(false);
      setSelectedId(null);
      setDetail(null);
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clear local tenants.');
    } finally {
      setClearing(false);
    }
  }

  async function handleDeleteTenant() {
    if (!deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      await apiRequest(`/api/admin/tenants/${encodeURIComponent(deleteTarget.tenantId)}`, {
        method: 'DELETE',
      });
      setNotice(`Removed ${deleteTarget.tenantId} from Mailcore Control's local registry.`);
      if (selectedId === deleteTarget.tenantId) {
        setSelectedId(null);
        setDetail(null);
      }
      setDeleteTarget(null);
      await loadTenants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove tenant.');
    } finally {
      setDeleting(false);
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
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={syncingFromMailharbor}
              onClick={handleSyncFromMailharbor}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${syncingFromMailharbor ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {syncingFromMailharbor ? 'Syncing…' : 'Sync from MailHarbor'}
            </button>
            <button
              type="button"
              onClick={() => setShowLinkModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
              Link Tenant ID
            </button>
            {tenants.length > 0 && (
              <button
                type="button"
                onClick={() => setShowClearModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                Clear Tenants
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              Provision Tenant
            </button>
          </div>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}
      {lastResetLink && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-950 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="font-semibold">
              Password setup link for {lastResetLink.email} ({lastResetLink.tenantId})
            </div>
            <div className="font-mono text-[11px] truncate mt-0.5 select-all">{lastResetLink.url}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleCopyText(lastResetLink.url)}
              className="inline-flex items-center gap-1 rounded-md border border-blue-300 bg-white px-2.5 py-1 text-xs font-medium text-blue-800 hover:bg-blue-100"
            >
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              Copy link
            </button>
            <button
              type="button"
              onClick={() => setLastResetLink(null)}
              className="text-blue-700 hover:text-blue-900"
              aria-label="Dismiss reset link"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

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

      {/* Bulk Actions Bar */}
      {!loading && selectedTenantIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs">
          <span className="font-medium text-slate-700">{selectedTenantIds.length} tenant(s) selected</span>
          <div className="flex flex-wrap items-center gap-2">
            {canSync && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={handleBulkSyncTenants}
                className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-60"
              >
                Sync Selected
              </button>
            )}
            {canSuspend && (
              <>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => setBulkConfirm('suspend')}
                  className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60"
                >
                  Suspend Selected
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => setBulkConfirm('reactivate')}
                  className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-60"
                >
                  Reactivate Selected
                </button>
              </>
            )}
            {canWrite && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => setBulkConfirm('delete')}
                className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 font-medium text-red-700 hover:bg-red-100 disabled:opacity-60"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                Delete Selected
              </button>
            )}
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setSelectedTenantIds([])}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-600 hover:bg-slate-50"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Tenant Table */}
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {loading ? (
          <TableSkeleton rows={5} cols={7} />
        ) : tenants.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-semibold text-slate-900">No tenants match your criteria</p>
            <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">
              New customer registrations on the client webmail backend automatically provision records here via the signed `/api/v1/platform/tenants` API.
            </p>
            {canWrite && (
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={syncingFromMailharbor}
                  onClick={handleSyncFromMailharbor}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingFromMailharbor ? 'animate-spin' : ''}`} aria-hidden="true" />
                  Sync from MailHarbor
                </button>
                <button
                  type="button"
                  onClick={() => setShowLinkModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
                >
                  <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                  Link MailHarbor Tenant
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Provision New Tenant
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="w-10 pl-5 pr-2 py-3">
                    <input
                      type="checkbox"
                      aria-label="Select all tenants"
                      checked={allTenantsSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = someTenantsSelected;
                      }}
                      onChange={toggleSelectAllTenants}
                      className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                    />
                  </th>
                  <th className="px-4 py-3 font-medium">Tenant / Domain</th>
                  <th className="px-4 py-3 font-medium">Subscription</th>
                  <th className="px-4 py-3 font-medium text-right">Users</th>
                  <th className="px-4 py-3 font-medium text-right">Mailboxes</th>
                  <th className="px-4 py-3 font-medium">Registered</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tenants.map((t) => {
                  const isSelected = selectedTenantIds.includes(t.tenantId);
                  return (
                  <tr key={t.tenantId} className={isSelected ? 'bg-blue-50/40' : 'hover:bg-slate-50/70'}>
                    <td className="w-10 pl-5 pr-2 py-3">
                      <input
                        type="checkbox"
                        aria-label={`Select tenant ${t.organizationName}`}
                        checked={isSelected}
                        onChange={() => toggleSelectTenant(t.tenantId)}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                      />
                    </td>
                    <td className="px-4 py-3">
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
                        {canWrite && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(t)}
                            title={`Delete ${t.organizationName}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-red-700 hover:text-red-900 whitespace-nowrap"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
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
              <div className="sm:col-span-2 border-t border-slate-100 pt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-slate-700">
                    Set initial password (optional)
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const generated = generateSecurePassword(16);
                        setForm({ ...form, password: generated });
                        setShowPassword(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      <KeyRound className="w-3 h-3" aria-hidden="true" />
                      Generate secure password
                    </button>
                    {form.password && (
                      <button
                        type="button"
                        onClick={() => handleCopyText(form.password, true)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Copy className="w-3 h-3" aria-hidden="true" />
                        {copiedPassword ? 'Copied' : 'Copy'}
                      </button>
                    )}
                  </div>
                </div>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    minLength={8}
                    autoComplete="new-password"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    placeholder="Leave blank to let tenant set via reset link"
                    className="w-full rounded-lg border border-slate-300 pl-3 pr-10 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
                  </button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.sendPasswordResetLink}
                      onChange={(e) => setForm({ ...form, sendPasswordResetLink: e.target.checked })}
                      className="rounded border-slate-300"
                    />
                    <span>Send password reset link so the new tenant can set their password</span>
                  </label>
                </div>
                <p className="text-[11px] text-slate-500">
                  Passwords are sent solely over the signed server-to-server request to MailHarbor and are never stored in Mailcore Control.
                </p>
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
                  <div className="flex flex-wrap items-center gap-2">
                    {canWrite && (
                      <button
                        type="button"
                        disabled={sendingResetFor === detail.tenant.tenantId}
                        onClick={() => handleSendPasswordReset(detail.tenant)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                      >
                        <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                        {sendingResetFor === detail.tenant.tenantId ? 'Sending…' : 'Send Password Reset'}
                      </button>
                    )}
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
                    {canWrite && (
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(detail.tenant)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Delete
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
      {/* Link Existing MailHarbor Tenant Modal */}
      {showLinkModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <form
            onSubmit={handleLinkMailharborTenant}
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4"
          >
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Link Existing MailHarbor Tenant</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Fetches the tenant from MailHarbor by its Canonical Tenant ID, registers it in Mailcore Control, assigns a licence key, and pushes the signed entitlement back to MailHarbor.
                </p>
              </div>
              <button type="button" onClick={() => setShowLinkModal(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  MailHarbor Canonical Tenant ID
                </label>
                <input
                  required
                  value={linkForm.tenantId}
                  onChange={(e) => setLinkForm({ ...linkForm, tenantId: e.target.value })}
                  placeholder="32251cab-d89a-49fc-9093-a596c99d460b"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Organization name (optional fallback)
                </label>
                <input
                  value={linkForm.organizationName}
                  onChange={(e) => setLinkForm({ ...linkForm, organizationName: e.target.value })}
                  placeholder="Auto-filled from MailHarbor if returned"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Primary domain (optional)</label>
                <input
                  value={linkForm.primaryDomain}
                  onChange={(e) => setLinkForm({ ...linkForm, primaryDomain: e.target.value })}
                  placeholder="Auto-filled if returned"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Contact email (optional)</label>
                <input
                  type="email"
                  value={linkForm.contactEmail}
                  onChange={(e) => setLinkForm({ ...linkForm, contactEmail: e.target.value })}
                  placeholder="Auto-filled if returned"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Assigned plan</label>
                <select
                  value={linkForm.planCode}
                  onChange={(e) => setLinkForm({ ...linkForm, planCode: e.target.value })}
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
                onClick={() => setShowLinkModal(false)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={linking}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {linking ? 'Linking…' : 'Import & Link Tenant'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirmation Modal for Clear All Local Tenants */}
      <ConfirmModal
        open={showClearModal}
        title="Clear all tenants from Mailcore Control?"
        description="This removes all tenant records, local subscriptions, licences, entitlements, and pending tenant sync items from Mailcore Control only. Customer accounts and emails in MailHarbor are never deleted."
        confirmLabel="Clear Local Registry"
        destructive
        busy={clearing}
        onCancel={() => setShowClearModal(false)}
        onConfirm={handleClearAllTenants}
      />

      {/* Confirmation Modal for Single Tenant Delete */}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={`Remove ${deleteTarget?.organizationName || ''}?`}
        description="This removes this tenant record and its local subscription, licence, and queued sync items from Mailcore Control only. It does not delete anything inside MailHarbor."
        confirmLabel="Remove from Mailcore"
        destructive
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDeleteTenant}
      />

      {/* Confirmation Modal for Bulk Tenant Actions */}
      <ConfirmModal
        open={Boolean(bulkConfirm)}
        title={
          bulkConfirm === 'suspend'
            ? `Suspend ${selectedTenantIds.length} selected tenant(s)?`
            : bulkConfirm === 'reactivate'
              ? `Reactivate ${selectedTenantIds.length} selected tenant(s)?`
              : `Delete ${selectedTenantIds.length} selected tenant(s)?`
        }
        description={
          bulkConfirm === 'suspend'
            ? 'Selected tenants will be suspended and synced to MailHarbor without deleting any customer mailbox data.'
            : bulkConfirm === 'reactivate'
              ? 'Selected tenants will be reactivated and synced live to MailHarbor.'
              : 'Selected tenant records and their local subscriptions, licences, entitlements, and queued sync items will be removed from Mailcore Control only. MailHarbor data is untouched.'
        }
        confirmLabel={
          bulkConfirm === 'suspend'
            ? 'Suspend Selected'
            : bulkConfirm === 'reactivate'
              ? 'Reactivate Selected'
              : 'Delete Selected'
        }
        destructive={bulkConfirm === 'suspend' || bulkConfirm === 'delete'}
        busy={bulkBusy}
        onCancel={() => setBulkConfirm(null)}
        onConfirm={handleBulkTenantConfirm}
      />
    </div>
  );
}
