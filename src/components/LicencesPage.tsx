import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser, LicenceRow, SubscriptionPlan, TenantRow } from '../types/admin.ts';
import { ConfirmModal, ErrorBanner, NoticeBanner, StatusText, TableSkeleton, formatDate, formatDateTime } from './StatusText.tsx';

type LicenceSortKey = 'licenceKey' | 'tenant' | 'plan' | 'issuedAt' | 'clientSync' | 'status';

export function LicencesPage({ currentAdmin }: { currentAdmin: AdminUser }) {
  const canWrite = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('licences.write');

  const [licences, setLicences] = useState<LicenceRow[]>([]);
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showIssue, setShowIssue] = useState(false);
  const [issueTenant, setIssueTenant] = useState('');
  const [issuePlan, setIssuePlan] = useState<number>(0);
  const [issueExpiry, setIssueExpiry] = useState('');
  const [issueNotes, setIssueNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingId, setSyncingId] = useState<number | null>(null);

  const [validateKey, setValidateKey] = useState('');
  const [validationResult, setValidationResult] = useState<{
    valid: boolean;
    status?: string;
    signatureVerified?: boolean;
    reason?: string;
    licence?: LicenceRow;
  } | null>(null);

  const [confirmTarget, setConfirmTarget] = useState<{ licence: LicenceRow; nextStatus: 'suspended' | 'revoked' | 'active' } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LicenceRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirm, setBulkConfirm] = useState<'revoke' | 'delete' | null>(null);
  const [sortKey, setSortKey] = useState<LicenceSortKey>('issuedAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      const [lRes, tRes, pRes] = await Promise.all([
        apiRequest<{ licences: LicenceRow[] }>('/api/admin/licences'),
        apiRequest<{ tenants: TenantRow[] }>('/api/admin/tenants'),
        apiRequest<{ plans: SubscriptionPlan[] }>('/api/admin/plans'),
      ]);
      setLicences(lRes.licences);
      setSelectedIds((prev) => prev.filter((id) => lRes.licences.some((l) => l.id === id)));
      setTenants(tRes.tenants);
      setPlans(pRes.plans);
      if (tRes.tenants[0] && !issueTenant) setIssueTenant(tRes.tenants[0].tenantId);
      if (pRes.plans[0] && !issuePlan) setIssuePlan(pRes.plans[0].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load licences.');
    } finally {
      setLoading(false);
    }
  }

  const sortedLicences = useMemo(() => {
    const mult = sortDir === 'asc' ? 1 : -1;
    return [...licences].sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case 'licenceKey':
          cmp = a.licenceKey.localeCompare(b.licenceKey);
          break;
        case 'tenant':
          cmp = (a.organizationName || a.tenantId).localeCompare(b.organizationName || b.tenantId);
          break;
        case 'plan':
          cmp = (a.planName || '').localeCompare(b.planName || '');
          break;
        case 'issuedAt':
          cmp = new Date(a.issuedAt).getTime() - new Date(b.issuedAt).getTime();
          break;
        case 'clientSync': {
          const tA = a.syncedToClientAt ? new Date(a.syncedToClientAt).getTime() : 0;
          const tB = b.syncedToClientAt ? new Date(b.syncedToClientAt).getTime() : 0;
          cmp = tA - tB;
          break;
        }
        case 'status':
          cmp = (a.status || '').localeCompare(b.status || '');
          break;
      }
      if (cmp === 0) cmp = a.licenceKey.localeCompare(b.licenceKey);
      return cmp * mult;
    });
  }, [licences, sortKey, sortDir]);

  const allSelected = sortedLicences.length > 0 && selectedIds.length === sortedLicences.length;
  const someSelected = selectedIds.length > 0 && selectedIds.length < sortedLicences.length;

  function toggleSort(nextKey: LicenceSortKey) {
    if (sortKey === nextKey) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(nextKey);
      setSortDir(nextKey === 'issuedAt' || nextKey === 'clientSync' ? 'desc' : 'asc');
    }
  }

  function renderSortIcon(key: LicenceSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-400 shrink-0" aria-hidden="true" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-slate-900 shrink-0" aria-hidden="true" />
    ) : (
      <ArrowDown className="w-3 h-3 text-slate-900 shrink-0" aria-hidden="true" />
    );
  }

  function toggleSelectAll() {
    if (allSelected) setSelectedIds([]);
    else setSelectedIds(sortedLicences.map((l) => l.id));
  }

  function toggleSelectOne(id: number) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  async function handleBulkSync() {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    let okCount = 0;
    let queuedCount = 0;
    let failCount = 0;
    try {
      for (const id of selectedIds) {
        try {
          const res = await apiRequest<{ clientSync?: { ok: boolean; queued: boolean } }>(
            `/api/admin/licences/${id}/sync`,
            { method: 'POST' },
          );
          if (res.clientSync?.ok) okCount += 1;
          else if (res.clientSync?.queued) queuedCount += 1;
          else failCount += 1;
        } catch {
          failCount += 1;
        }
      }
      setNotice(
        `Bulk sync finished for ${selectedIds.length} licence(s): ${okCount} synced live${
          queuedCount > 0 ? `, ${queuedCount} queued` : ''
        }${failCount > 0 ? `, ${failCount} failed` : ''}.`,
      );
      await loadAll();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkConfirmAction() {
    if (!bulkConfirm || selectedIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const id of selectedIds) {
        try {
          if (bulkConfirm === 'revoke') {
            await apiRequest(`/api/admin/licences/${id}/status`, {
              method: 'POST',
              body: JSON.stringify({ status: 'revoked' }),
            });
          } else {
            await apiRequest(`/api/admin/licences/${id}`, { method: 'DELETE' });
          }
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      setNotice(
        bulkConfirm === 'revoke'
          ? `Revoked ${okCount} licence(s)${failCount > 0 ? ` (${failCount} failed)` : ''}. Affected tenants were returned to the Free Plan and synced to MailHarbor.`
          : `Deleted ${okCount} licence(s)${failCount > 0 ? ` (${failCount} failed)` : ''}. Affected tenants were returned to the Free Plan and synced to MailHarbor.`,
      );
      setSelectedIds([]);
      setBulkConfirm(null);
      await loadAll();
    } finally {
      setBulkBusy(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleIssue(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        licence: LicenceRow;
        clientSync?: { ok: boolean; queued: boolean };
      }>('/api/admin/licences', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: issueTenant,
          planId: issuePlan,
          expiresAt: issueExpiry ? new Date(issueExpiry).toISOString() : null,
          notes: issueNotes || undefined,
        }),
      });
      const syncMsg = res.clientSync?.ok
        ? ' Reflected on the tenant account and synced to client API.'
        : res.clientSync?.queued
          ? ' Reflected on the tenant account; client API delivery queued.'
          : ' Reflected on the tenant account.';
      setNotice(`Licence ${res.licence.licenceKey} issued and signed.${syncMsg}`);
      setShowIssue(false);
      setIssueNotes('');
      setIssueExpiry('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to issue licence.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRenew(id: number) {
    setError(null);
    try {
      const res = await apiRequest<{
        licence: LicenceRow;
        clientSync?: { ok: boolean; queued: boolean };
      }>(`/api/admin/licences/${id}/renew`, {
        method: 'POST',
        body: JSON.stringify({ months: 12 }),
      });
      setNotice(
        `Licence ${res.licence.licenceKey} renewed for 12 months.${
          res.clientSync?.ok
            ? ' Synced to client API.'
            : res.clientSync?.queued
              ? ' Queued for client API delivery.'
              : ''
        }`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to renew licence.');
    }
  }

  async function handleStatusChange() {
    if (!confirmTarget) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        revertedToFree?: boolean;
        clientSync?: { ok: boolean; queued: boolean };
      }>(
        `/api/admin/licences/${confirmTarget.licence.id}/status`,
        {
          method: 'POST',
          body: JSON.stringify({ status: confirmTarget.nextStatus }),
        },
      );
      const revertNote = res.revertedToFree ? ' Tenant returned to the Free Plan.' : '';
      setNotice(
        `Licence ${confirmTarget.licence.licenceKey} marked as ${confirmTarget.nextStatus}.${revertNote}${
          res.clientSync?.ok
            ? ' Synced live to MailHarbor.'
            : res.clientSync?.queued
              ? ' Queued for MailHarbor delivery.'
              : ''
        }`,
      );
      setConfirmTarget(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update licence status.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteLicence() {
    if (!deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await apiRequest<{
        revertedToFree?: boolean;
        clientSync?: { ok: boolean; queued: boolean };
      }>(`/api/admin/licences/${deleteTarget.id}`, {
        method: 'DELETE',
      });
      const syncNote = res.clientSync?.ok
        ? ' Synced live to MailHarbor.'
        : res.clientSync?.queued
          ? ' Queued for MailHarbor delivery.'
          : '';
      setNotice(
        `Licence ${deleteTarget.licenceKey} deleted.${
          res.revertedToFree ? ' Tenant returned to the Free Plan.' : ''
        }${syncNote}`,
      );
      setDeleteTarget(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete licence.');
    } finally {
      setDeleting(false);
    }
  }

  async function runValidation(keyToValidate: string) {
    const trimmed = keyToValidate.trim();
    if (!trimmed) return;
    setError(null);
    setValidateKey(trimmed);
    try {
      const res = await apiRequest<{
        valid: boolean;
        status?: string;
        signatureVerified?: boolean;
        reason?: string;
        licence?: LicenceRow;
      }>('/api/admin/licences/validate', {
        method: 'POST',
        body: JSON.stringify({ licenceKey: trimmed }),
      });
      setValidationResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Validation check failed.');
    }
  }

  async function handleValidate(e: FormEvent) {
    e.preventDefault();
    await runValidation(validateKey);
  }

  async function handleSyncLicence(lic: LicenceRow) {
    setSyncingId(lic.id);
    setError(null);
    try {
      const res = await apiRequest<{
        valid: boolean;
        signatureVerified: boolean;
        clientSync?: { ok: boolean; queued: boolean; error?: string };
      }>(`/api/admin/licences/${lic.id}/sync`, { method: 'POST' });
      const statusLabel = res.valid ? 'Valid' : 'Invalid/Expired';
      const deliveryLabel = res.clientSync?.ok
        ? 'Synced live to client API.'
        : res.clientSync?.queued
          ? 'Queued for client API delivery (configure Client API URL in Settings to deliver immediately).'
          : res.clientSync?.error || 'Client sync did not complete.';
      setNotice(`Licence ${lic.licenceKey} verified (${statusLabel}, HMAC ${res.signatureVerified ? 'OK' : 'mismatch'}). ${deliveryLabel}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync licence.');
    } finally {
      setSyncingId(null);
    }
  }

  async function handleSyncAllActive() {
    setSyncingAll(true);
    setError(null);
    try {
      const res = await apiRequest<{ total: number; delivered: number; queued: number }>(
        '/api/admin/licences/sync-active',
        { method: 'POST' },
      );
      if (res.total === 0) {
        setNotice('No active tenant licences found to synchronize.');
      } else if (res.queued > 0) {
        setNotice(
          `Verified ${res.total} active licence(s): ${res.delivered} synced live, ${res.queued} queued for client API delivery.`,
        );
      } else {
        setNotice(`Verified and synced ${res.delivered} of ${res.total} active licence(s) to the client API.`);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync active licences.');
    } finally {
      setSyncingAll(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Licence Management</h1>
          <p className="mt-1 text-sm text-slate-500">
            Cryptographically signed platform entitlements. Stage 1 Free plan licences are active with zero payment requirement.
          </p>
        </div>
        {canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            {licences.length > 0 && (
              <button
                type="button"
                disabled={syncingAll}
                onClick={handleSyncAllActive}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncingAll ? 'animate-spin' : ''}`} aria-hidden="true" />
                {syncingAll ? 'Syncing…' : 'Sync Active Licences'}
              </button>
            )}
            {tenants.length > 0 && (
              <button
                type="button"
                onClick={() => setShowIssue(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Issue Licence
              </button>
            )}
          </div>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* Validate Licence Signature Tool */}
      <form onSubmit={handleValidate} className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <div className="flex-1">
            <label className="block text-xs font-medium text-slate-700 mb-1.5">Validate licence key & entitlement signature</label>
            <input
              required
              value={validateKey}
              onChange={(e) => setValidateKey(e.target.value)}
              placeholder="MC-XXXX-XXXX-XXXX-XXXX"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-blue-600 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-slate-50 px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="w-4 h-4" aria-hidden="true" />
            Verify Signature
          </button>
        </div>
        {validationResult && (
          <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-4 text-xs">
            <span className={validationResult.valid ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
              {validationResult.valid ? 'Valid licence' : 'Invalid or inactive'}
            </span>
            {validationResult.status && <span className="text-slate-600">Status: {validationResult.status}</span>}
            {typeof validationResult.signatureVerified === 'boolean' && (
              <span className="text-slate-600">
                HMAC signature: {validationResult.signatureVerified ? 'Verified' : 'Mismatch'}
              </span>
            )}
            {validationResult.reason && <span className="text-red-600">{validationResult.reason}</span>}
          </div>
        )}
      </form>

      {/* Sort & Bulk Actions Bar */}
      {!loading && licences.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="licence-sort-select" className="font-medium text-slate-600">
              Sort by
            </label>
            <select
              id="licence-sort-select"
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as LicenceSortKey)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
            >
              <option value="licenceKey">Licence key</option>
              <option value="tenant">Tenant</option>
              <option value="plan">Plan</option>
              <option value="issuedAt">Issued / Expires</option>
              <option value="clientSync">Client Sync</option>
              <option value="status">Status</option>
            </select>
            <button
              type="button"
              onClick={() => setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              title="Toggle sort direction"
            >
              {sortDir === 'asc' ? <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />}
              {sortDir === 'asc' ? 'Asc' : 'Desc'}
            </button>
          </div>

          {selectedIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-slate-700">{selectedIds.length} selected</span>
              {canWrite && (
                <>
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={handleBulkSync}
                    className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-60"
                  >
                    Sync Selected
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirm('revoke')}
                    className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60"
                  >
                    Revoke Selected
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirm('delete')}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 font-medium text-red-700 hover:bg-red-100 disabled:opacity-60"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Delete Selected
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => setSelectedIds([])}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-600 hover:bg-slate-50"
              >
                Clear
              </button>
            </div>
          )}
        </div>
      )}

      {/* Licence Table */}
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {loading ? (
          <TableSkeleton rows={4} cols={7} />
        ) : licences.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <KeyRound className="w-6 h-6 text-slate-400 mx-auto" aria-hidden="true" />
            <p className="mt-2 text-sm font-semibold text-slate-900">No licences issued yet</p>
            <p className="mt-1 text-xs text-slate-500">
              Licences are automatically created when a tenant is provisioned on the Free plan or any future tier.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="w-10 pl-5 pr-2 py-3">
                    <input
                      type="checkbox"
                      aria-label="Select all licences"
                      checked={allSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = someSelected;
                      }}
                      onChange={toggleSelectAll}
                      className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                    />
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('licenceKey')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Licence key {renderSortIcon('licenceKey')}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('tenant')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Tenant {renderSortIcon('tenant')}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('plan')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Plan {renderSortIcon('plan')}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('issuedAt')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Issued / Expires {renderSortIcon('issuedAt')}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('clientSync')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Client Sync {renderSortIcon('clientSync')}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">
                    <button type="button" onClick={() => toggleSort('status')} className="inline-flex items-center gap-1 hover:text-slate-900">
                      Status {renderSortIcon('status')}
                    </button>
                  </th>
                  <th className="px-5 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedLicences.map((lic) => {
                  const isSelected = selectedIds.includes(lic.id);
                  return (
                  <tr key={lic.id} className={isSelected ? 'bg-blue-50/40' : 'hover:bg-slate-50/70'}>
                    <td className="w-10 pl-5 pr-2 py-3">
                      <input
                        type="checkbox"
                        aria-label={`Select licence ${lic.licenceKey}`}
                        checked={isSelected}
                        onChange={() => toggleSelectOne(lic.id)}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-blue-600"
                      />
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-mono font-medium text-slate-900">{lic.licenceKey}</div>
                      <div className="font-mono text-[10px] text-slate-400">sig:{lic.signature.slice(0, 14)}…</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="text-slate-900">{lic.organizationName}</div>
                      <div className="font-mono text-[11px] text-slate-500">{lic.tenantId}</div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{lic.planName}</td>
                    <td className="px-4 py-3 font-mono tabular-nums text-slate-600">
                      <div>{formatDate(lic.issuedAt)}</div>
                      <div className="text-[11px] text-slate-400">
                        {lic.expiresAt ? `Exp: ${formatDate(lic.expiresAt)}` : 'No expiration'}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-[11px]">
                      {lic.syncedToClientAt ? (
                        <div>
                          <span className="font-medium text-emerald-700">Synced</span>
                          {lic.entitlementVersion && (
                            <span className="text-slate-400"> · v{lic.entitlementVersion}</span>
                          )}
                          <div className="font-mono text-[10px] text-slate-400">
                            {formatDateTime(lic.syncedToClientAt)}
                          </div>
                        </div>
                      ) : (
                        <div>
                          <span className="font-medium text-amber-700">Pending sync</span>
                          {lic.entitlementVersion && (
                            <div className="font-mono text-[10px] text-slate-400">v{lic.entitlementVersion}</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusText status={lic.status} />
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => runValidation(lic.licenceKey)}
                          className="text-xs font-medium text-slate-700 hover:text-slate-900 whitespace-nowrap"
                        >
                          Validate
                        </button>
                        {canWrite && (
                          <>
                            <button
                              type="button"
                              disabled={syncingId === lic.id}
                              onClick={() => handleSyncLicence(lic)}
                              className="text-xs font-medium text-indigo-700 hover:text-indigo-900 disabled:opacity-50 whitespace-nowrap"
                            >
                              {syncingId === lic.id ? 'Syncing…' : 'Sync'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRenew(lic.id)}
                              className="text-xs font-medium text-blue-700 hover:text-blue-900 whitespace-nowrap"
                            >
                              Renew +12m
                            </button>
                            {lic.status === 'active' ? (
                              <button
                                type="button"
                                onClick={() => setConfirmTarget({ licence: lic, nextStatus: 'suspended' })}
                                className="text-xs font-medium text-amber-700 hover:text-amber-900 whitespace-nowrap"
                              >
                                Suspend
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmTarget({ licence: lic, nextStatus: 'active' })}
                                className="text-xs font-medium text-emerald-700 hover:text-emerald-900 whitespace-nowrap"
                              >
                                Activate
                              </button>
                            )}
                            {lic.status !== 'revoked' && (
                              <button
                                type="button"
                                onClick={() => setConfirmTarget({ licence: lic, nextStatus: 'revoked' })}
                                className="text-xs font-medium text-red-700 hover:text-red-900 whitespace-nowrap"
                              >
                                Revoke
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(lic)}
                              title={`Delete licence ${lic.licenceKey}`}
                              className="inline-flex items-center gap-1 text-xs font-medium text-red-700 hover:text-red-900 whitespace-nowrap"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              Delete
                            </button>
                          </>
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

      {/* Issue Licence Modal */}
      {showIssue && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <form onSubmit={handleIssue} className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4">
            <h2 className="text-base font-semibold text-slate-900">Issue Platform Licence</h2>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Tenant</label>
              <select
                value={issueTenant}
                onChange={(e) => setIssueTenant(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {tenants.map((t) => (
                  <option key={t.tenantId} value={t.tenantId}>{t.organizationName}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Plan</label>
              <select
                value={issuePlan}
                onChange={(e) => setIssuePlan(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Expiration date (optional)</label>
              <input
                type="date"
                value={issueExpiry}
                onChange={(e) => setIssueExpiry(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Notes</label>
              <input
                value={issueNotes}
                onChange={(e) => setIssueNotes(e.target.value)}
                placeholder="Stage 1 Free licence"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button type="button" onClick={() => setShowIssue(false)} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700">
                Cancel
              </button>
              <button type="submit" disabled={busy} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white">
                {busy ? 'Issuing…' : 'Issue Licence'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmModal
        open={Boolean(confirmTarget)}
        title={`Change licence status to ${confirmTarget?.nextStatus}?`}
        description={
          confirmTarget?.nextStatus === 'revoked'
            ? `This revokes licence ${confirmTarget.licence.licenceKey}, returns the tenant back to the Free Plan on the tenant dashboard and in MailHarbor, and records the change in the audit trail.`
            : `This updates licence ${confirmTarget?.licence.licenceKey}, syncs the change to MailHarbor, and records it in the immutable audit trail.`
        }
        confirmLabel="Confirm Update"
        destructive={confirmTarget?.nextStatus === 'revoked' || confirmTarget?.nextStatus === 'suspended'}
        busy={busy}
        onCancel={() => setConfirmTarget(null)}
        onConfirm={handleStatusChange}
      />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={`Delete licence ${deleteTarget?.licenceKey || ''}?`}
        description="This permanently removes the licence, returns the tenant back to the Free Plan on the tenant dashboard and in MailHarbor, and records the action in the audit log."
        confirmLabel="Delete Licence"
        destructive
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDeleteLicence}
      />

      <ConfirmModal
        open={Boolean(bulkConfirm)}
        title={
          bulkConfirm === 'revoke'
            ? `Revoke ${selectedIds.length} selected licence(s)?`
            : `Delete ${selectedIds.length} selected licence(s)?`
        }
        description={
          bulkConfirm === 'revoke'
            ? 'All selected licences will be revoked, their tenants will be returned to the Free Plan on the tenant dashboard and in MailHarbor, and each change will be recorded in the audit log.'
            : 'All selected licences will be permanently removed, their tenants will be returned to the Free Plan on the tenant dashboard and in MailHarbor, and each deletion will be recorded in the audit log.'
        }
        confirmLabel={bulkConfirm === 'revoke' ? 'Revoke Selected' : 'Delete Selected'}
        destructive
        busy={bulkBusy}
        onCancel={() => setBulkConfirm(null)}
        onConfirm={handleBulkConfirmAction}
      />
    </div>
  );
}
