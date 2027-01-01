import { useEffect, useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser, PlanFeatures, SubscriptionPlan, TenantRow } from '../types/admin.ts';
import { ConfirmModal, ErrorBanner, NoticeBanner, StatusText, TableSkeleton } from './StatusText.tsx';

const DEFAULT_FEATURES: PlanFeatures = {
  customDomains: false,
  externalImapSync: true,
  prioritySupport: false,
  auditExport: false,
  sso: false,
  apiAccess: false,
};

function formatPlanPrice(plan: { code: string; priceMonthlyCents: number; currency: string }) {
  if (plan.code === 'enterprise') return { amount: 'Custom', suffix: '' };
  const major = Math.round(plan.priceMonthlyCents / 100);
  if (plan.priceMonthlyCents === 0) {
    return {
      amount: plan.currency === 'NGN' ? '₦0' : '$0',
      suffix: ' / month',
    };
  }
  const symbol = plan.currency === 'NGN' ? '₦' : plan.currency === 'USD' ? '$' : `${plan.currency} `;
  return {
    amount: `${symbol}${major.toLocaleString('en-US')}`,
    suffix: ' / mo',
  };
}

function formatLimit(planCode: string, value: number, suffix = '') {
  if (planCode === 'enterprise') return 'Unlimited';
  return `${value}${suffix}`;
}

export function PlansPage({ currentAdmin }: { currentAdmin: AdminUser }) {
  const canWritePlans = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('plans.write');
  const canWriteSubs = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('subscriptions.write');

  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [editingPlan, setEditingPlan] = useState<SubscriptionPlan | null>(null);
  const [creatingPlan, setCreatingPlan] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SubscriptionPlan | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [form, setForm] = useState({
    code: '',
    name: '',
    description: '',
    maxUsers: 1,
    maxPrimaryMailboxes: 1,
    maxConnectedAccounts: 3,
    maxTotalMailboxes: 4,
    priceMonthlyCents: 0,
    currency: 'NGN',
    status: 'active' as 'active' | 'draft' | 'archived',
    isPublic: true,
    features: { ...DEFAULT_FEATURES },
  });

  const [assignTenantId, setAssignTenantId] = useState('');
  const [assignPlanId, setAssignPlanId] = useState<number>(0);
  const [assignBusy, setAssignBusy] = useState(false);

  async function loadData() {
    setLoading(true);
    setError(null);
    try {
      const [pRes, tRes] = await Promise.all([
        apiRequest<{ plans: SubscriptionPlan[] }>('/api/admin/plans'),
        apiRequest<{ tenants: TenantRow[] }>('/api/admin/tenants'),
      ]);
      setPlans(pRes.plans);
      setTenants(tRes.tenants);
      if (pRes.plans.length > 0 && !assignPlanId) {
        setAssignPlanId(pRes.plans[0].id);
      }
      if (tRes.tenants.length > 0 && !assignTenantId) {
        setAssignTenantId(tRes.tenants[0].tenantId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load subscription plans.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadData();
  }, []);

  function openEdit(plan: SubscriptionPlan) {
    setCreatingPlan(false);
    setEditingPlan(plan);
    setForm({
      code: plan.code,
      name: plan.name,
      description: plan.description,
      maxUsers: plan.maxUsers,
      maxPrimaryMailboxes: plan.maxPrimaryMailboxes,
      maxConnectedAccounts: plan.maxConnectedAccounts,
      maxTotalMailboxes: plan.maxTotalMailboxes,
      priceMonthlyCents: plan.priceMonthlyCents,
      currency: plan.currency,
      status: plan.status,
      isPublic: plan.isPublic,
      features: { ...plan.features },
    });
  }

  function openCreate() {
    setEditingPlan(null);
    setCreatingPlan(true);
    setForm({
      code: '',
      name: '',
      description: '',
      maxUsers: 5,
      maxPrimaryMailboxes: 5,
      maxConnectedAccounts: 10,
      maxTotalMailboxes: 15,
      priceMonthlyCents: 250000,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      features: { ...DEFAULT_FEATURES },
    });
  }

  async function handleSavePlan(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      if (editingPlan) {
        const res = await apiRequest<{
          plan: SubscriptionPlan;
          syncedTenants?: number;
          deliveredCount?: number;
          queuedCount?: number;
        }>(`/api/admin/plans/${editingPlan.id}`, {
          method: 'PATCH',
          body: JSON.stringify(form),
        });
        const total = res.syncedTenants ?? 0;
        const delivered = res.deliveredCount ?? 0;
        const queued = res.queuedCount ?? 0;
        const syncSummary =
          total === 0
            ? 'No active tenants currently on this plan.'
            : queued > 0
              ? `Re-issued limits for ${total} tenant(s): ${delivered} synced live, ${queued} queued for client delivery.`
              : `Synced updated limits to ${delivered} of ${total} tenant(s).`;
        setNotice(`Plan "${form.name}" updated. ${syncSummary}`);
      } else {
        await apiRequest('/api/admin/plans', {
          method: 'POST',
          body: JSON.stringify(form),
        });
        setNotice(`Plan "${form.name}" created.`);
      }
      setEditingPlan(null);
      setCreatingPlan(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save subscription plan.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeletePlan() {
    if (!deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await apiRequest<{
        deleted: boolean;
        revertedTenants: number;
        deliveredCount: number;
        queuedCount: number;
      }>(`/api/admin/plans/${deleteTarget.id}`, {
        method: 'DELETE',
      });
      const revertNote =
        res.revertedTenants > 0
          ? ` ${res.revertedTenants} tenant(s) reverted to Free plan (${res.deliveredCount} synced live${
              res.queuedCount > 0 ? `, ${res.queuedCount} queued` : ''
            }).`
          : '';
      setNotice(`Plan "${deleteTarget.name}" deleted.${revertNote}`);
      if (assignPlanId === deleteTarget.id) {
        const remaining = plans.filter((p) => p.id !== deleteTarget.id);
        setAssignPlanId(remaining[0]?.id ?? 0);
      }
      setDeleteTarget(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete subscription plan.');
    } finally {
      setDeleting(false);
    }
  }

  async function handleAssignSubscription(e: FormEvent) {
    e.preventDefault();
    if (!assignTenantId || !assignPlanId) return;
    setAssignBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{ entitlement: { version: number }; clientSync?: { queued: boolean } }>(
        `/api/admin/subscriptions/${encodeURIComponent(assignTenantId)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ planId: assignPlanId, status: 'active' }),
        },
      );
      setNotice(
        `Signed entitlement v${res.entitlement.version} issued for ${assignTenantId}.${
          res.clientSync?.queued ? ' Queued for outbound client API delivery.' : ''
        }`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to assign subscription.');
    } finally {
      setAssignBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Plans & Subscriptions</h1>
          <p className="mt-1 text-sm text-slate-500">
            Centralized Naira (NGN) subscription tiers. Updating plan limits automatically re-issues signed entitlements and pushes updates to subscribed client accounts.
          </p>
        </div>
        {canWritePlans && (
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            New Plan
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white">
          <TableSkeleton rows={3} cols={5} />
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {plans.map((plan) => {
            const price = formatPlanPrice(plan);
            return (
              <div key={plan.id} className="rounded-xl border border-slate-200 bg-white p-5 flex flex-col justify-between">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h2 className="text-base font-semibold text-slate-900">{plan.name}</h2>
                      <p className="font-mono text-[11px] text-slate-500 mt-0.5">
                        {plan.code} · {plan.isPublic ? 'Public' : 'Hidden'}{plan.isDefault ? ' · Default' : ''}
                      </p>
                    </div>
                    <StatusText status={plan.status} />
                  </div>

                  <p className="mt-3 text-xs text-slate-600 leading-relaxed">{plan.description}</p>

                  <div className="mt-4 pt-4 border-t border-slate-100">
                    <div className="text-2xl font-semibold text-slate-900 tabular-nums">
                      {price.amount}
                      {price.suffix && <span className="text-xs font-normal text-slate-500">{price.suffix}</span>}
                    </div>
                  </div>

                  <dl className="mt-4 space-y-2 text-xs border-t border-slate-100 pt-4">
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Workspace users</dt>
                      <dd className="font-mono font-medium tabular-nums text-slate-900">{formatLimit(plan.code, plan.maxUsers)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Primary mailboxes</dt>
                      <dd className="font-mono font-medium tabular-nums text-slate-900">{formatLimit(plan.code, plan.maxPrimaryMailboxes)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Additional connected accounts</dt>
                      <dd className="font-mono font-medium tabular-nums text-slate-900">{formatLimit(plan.code, plan.maxConnectedAccounts)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Max connected mailboxes</dt>
                      <dd className="font-mono font-semibold tabular-nums text-slate-900">{formatLimit(plan.code, plan.maxTotalMailboxes)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Active tenants</dt>
                      <dd className="font-mono font-medium tabular-nums text-slate-900">{plan.subscriberCount ?? 0}</dd>
                    </div>
                  </dl>
                </div>

              {canWritePlans && (
                <div className="mt-5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openEdit(plan)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                    Configure Plan Limits
                  </button>
                  {!plan.isDefault && plan.code !== 'free' && (
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(plan)}
                      title={`Delete ${plan.name}`}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 transition-colors shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      Delete
                    </button>
                  )}
                </div>
              )}
            </div>
            );
          })}
        </div>
      )}

      {/* Assign Subscription / Push Signed Entitlement */}
      {canWriteSubs && tenants.length > 0 && (
        <form onSubmit={handleAssignSubscription} className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-sm font-semibold text-slate-900">Assign Plan & Push Signed Entitlement</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Issues a new versioned HMAC-signed entitlement snapshot and delivers it to the client application API (queued if offline).
          </p>
          <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Tenant</label>
              <select
                value={assignTenantId}
                onChange={(e) => setAssignTenantId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {tenants.map((t) => (
                  <option key={t.tenantId} value={t.tenantId}>
                    {t.organizationName} ({t.tenantId})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Target plan</label>
              <select
                value={assignPlanId}
                onChange={(e) => setAssignPlanId(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {p.code === 'enterprise' ? 'Unlimited / custom' : `${p.maxTotalMailboxes} mailboxes max`}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              disabled={assignBusy}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {assignBusy ? 'Issuing…' : 'Issue Signed Entitlement'}
            </button>
          </div>
        </form>
      )}

      {/* Edit / Create Plan Modal */}
      {(editingPlan || creatingPlan) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <form
            onSubmit={handleSavePlan}
            className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4"
          >
            <div className="flex items-start justify-between">
              <h2 className="text-base font-semibold text-slate-900">
                {editingPlan ? `Configure ${editingPlan.name}` : 'Create Subscription Plan'}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setEditingPlan(null);
                  setCreatingPlan(false);
                }}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Plan code</label>
                <input
                  required
                  disabled={Boolean(editingPlan)}
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })}
                  placeholder="pro_team"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono disabled:bg-slate-50"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Plan name</label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Description</label>
                <textarea
                  required
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Maximum users</label>
                <input
                  type="number"
                  min={1}
                  value={form.maxUsers}
                  onChange={(e) => setForm({ ...form, maxUsers: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Primary mailboxes</label>
                <input
                  type="number"
                  min={1}
                  value={form.maxPrimaryMailboxes}
                  onChange={(e) => setForm({ ...form, maxPrimaryMailboxes: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Additional connected accounts</label>
                <input
                  type="number"
                  min={0}
                  value={form.maxConnectedAccounts}
                  onChange={(e) => setForm({ ...form, maxConnectedAccounts: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Max total mailboxes</label>
                <input
                  type="number"
                  min={1}
                  value={form.maxTotalMailboxes}
                  onChange={(e) => setForm({ ...form, maxTotalMailboxes: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Monthly price ({form.currency === 'NGN' ? '₦' : form.currency})
                </label>
                <input
                  type="number"
                  min={0}
                  step="1"
                  value={Math.round(form.priceMonthlyCents / 100)}
                  onChange={(e) => setForm({ ...form, priceMonthlyCents: Math.max(0, Math.round(Number(e.target.value) * 100)) })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Currency</label>
                <select
                  value={form.currency}
                  onChange={(e) => setForm({ ...form, currency: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="NGN">NGN (₦ Naira)</option>
                  <option value="USD">USD ($ Dollar)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Status</label>
                <select
                  value={form.status}
                  onChange={(e) => setForm({ ...form, status: e.target.value as 'active' | 'draft' | 'archived' })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="active">Active</option>
                  <option value="draft">Draft (future paid tier)</option>
                  <option value="archived">Archived</option>
                </select>
              </div>
            </div>

            <div className="border-t border-slate-200 pt-4">
              <p className="text-xs font-medium text-slate-700 mb-2">Feature permissions</p>
              <div className="grid grid-cols-2 gap-2 text-xs">
                {(Object.keys(form.features) as Array<keyof PlanFeatures>).map((feat) => (
                  <label key={feat} className="flex items-center gap-2 text-slate-700">
                    <input
                      type="checkbox"
                      checked={form.features[feat]}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          features: { ...form.features, [feat]: e.target.checked },
                        })
                      }
                      className="rounded border-slate-300"
                    />
                    <span>{feat.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())}</span>
                  </label>
                ))}
                <label className="flex items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={form.isPublic}
                    onChange={(e) => setForm({ ...form, isPublic: e.target.checked })}
                    className="rounded border-slate-300"
                  />
                  <span>Visible to customers</span>
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => {
                  setEditingPlan(null);
                  setCreatingPlan(false);
                }}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Save Plan'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={`Delete plan "${deleteTarget?.name || ''}"?`}
        description="This permanently removes the plan. Any tenants currently on this plan will be moved back to the Free Plan and synced to MailHarbor."
        confirmLabel="Delete Plan"
        destructive
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDeletePlan}
      />
    </div>
  );
}
