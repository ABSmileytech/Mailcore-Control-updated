import { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { DashboardPayload, NavSection } from '../types/admin.ts';
import { ErrorBanner, StatusText, TableSkeleton, formatDateTime } from './StatusText.tsx';

export function OverviewPage({ onNavigate }: { onNavigate: (section: NavSection) => void }) {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadDashboard() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<DashboardPayload>('/api/admin/dashboard');
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load dashboard overview.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadDashboard();
  }, []);

  if (error) {
    return (
      <div className="space-y-4">
        <ErrorBanner message={error} />
        <button
          type="button"
          onClick={loadDashboard}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          Retry
        </button>
      </div>
    );
  }

  const summary = data?.summary;
  const health = data?.integrationHealth;

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Platform Overview</h1>
          <p className="mt-1 text-sm text-slate-500">
            Independent administrative registry metrics paired with client application synchronization telemetry.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={loadDashboard}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => onNavigate('tenants')}
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            Manage Tenants
          </button>
        </div>
      </div>

      {/* Primary KPI Grid — Explicitly labeled data source provenance */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Registered tenants</span>
            <span>Local registry</span>
          </div>
          <p className="mt-3 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {loading ? '—' : summary?.totalTenants ?? 0}
          </p>
          <p className="mt-2 text-xs text-slate-500 tabular-nums">
            {summary?.activeTenants ?? 0} active · {summary?.suspendedTenants ?? 0} suspended
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Customer users</span>
            <span>Client API synced</span>
          </div>
          <p className="mt-3 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {loading ? '—' : summary?.totalUsers ?? 0}
          </p>
          <p className="mt-2 text-xs text-slate-500 tabular-nums">
            {summary?.clientApiSourceCount ?? 0} via API · {summary?.localSourceCount ?? 0} manual
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Connected email accounts</span>
            <span>Client API synced</span>
          </div>
          <p className="mt-3 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {loading ? '—' : summary?.totalMailboxes ?? 0}
          </p>
          <p className="mt-2 text-xs text-slate-500 tabular-nums">
            {summary?.totalPrimaryMailboxes ?? 0} primary · {summary?.totalConnectedMailboxes ?? 0} external
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Active subscriptions</span>
            <span>Local registry</span>
          </div>
          <p className="mt-3 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {loading ? '—' : summary?.activeSubscriptions ?? 0}
          </p>
          <p className="mt-2 text-xs text-slate-500 tabular-nums">
            {summary?.freeTierSubscriptions ?? 0} Free plan · {summary?.activeLicences ?? 0} active licences
          </p>
        </div>
      </div>

      {/* Charts & Integration Health */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Tenant & Mailbox Registrations</h2>
              <p className="text-xs text-slate-500 mt-0.5">Last 14 days from administrative PostgreSQL registry</p>
            </div>
            <span className="text-xs text-slate-500 tabular-nums">14d window</span>
          </div>
          <div className="h-64 w-full">
            {loading ? (
              <div className="h-full w-full rounded-lg bg-slate-50" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data?.charts.registrationsByDay ?? []} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0f172a',
                      border: 'none',
                      borderRadius: '8px',
                      color: '#f8fafc',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="registered" name="Tenants registered" fill="#0f172a" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="mailboxes" name="Mailboxes provisioned" fill="#2563eb" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Client Application Integration Health */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 flex flex-col justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Client API Integration Health</h2>
            <p className="text-xs text-slate-500 mt-0.5">Server-to-server status (versioned /api/v1/platform)</p>

            <dl className="mt-5 divide-y divide-slate-100 text-xs">
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Client API endpoint</dt>
                <dd className="font-medium text-slate-900">
                  {health?.clientApiConfigured ? 'Configured' : 'Not configured'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Last successful sync</dt>
                <dd className="font-mono text-slate-900 tabular-nums">
                  {health?.lastSuccessfulSync ? formatDateTime(health.lastSuccessfulSync) : 'None yet'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Pending queue items</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums">
                  {health?.pendingQueueCount ?? 0}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Failed queue items</dt>
                <dd className={`font-mono font-medium tabular-nums ${(health?.failedQueueCount ?? 0) > 0 ? 'text-red-700' : 'text-slate-900'}`}>
                  {health?.failedQueueCount ?? 0}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-slate-600">Failed API requests</dt>
                <dd className={`font-mono font-medium tabular-nums ${(health?.failedApiRequests ?? 0) > 0 ? 'text-amber-700' : 'text-slate-900'}`}>
                  {health?.failedApiRequests ?? 0}
                </dd>
              </div>
            </dl>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('integrations')}
            className="mt-5 inline-flex items-center justify-between rounded-lg border border-slate-300 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors"
          >
            <span>Open monitoring & API docs</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Bottom Split: Recent Tenants & Recent Admin Activity */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Recently Registered Tenants</h2>
              <p className="text-xs text-slate-500">Latest records in local tenant registry</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('tenants')}
              className="text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
            >
              View all
            </button>
          </div>
          {loading ? (
            <TableSkeleton rows={4} cols={4} />
          ) : !data?.recentTenants.length ? (
            <div className="px-5 py-10 text-center">
              <p className="text-sm font-medium text-slate-900">No tenants registered yet</p>
              <p className="mt-1 text-xs text-slate-500">
                Provision a tenant manually or test the signed client provisioning API to populate the registry.
              </p>
              <button
                type="button"
                onClick={() => onNavigate('integrations')}
                className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
              >
                Test Client API Provisioning
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Organization</th>
                    <th className="px-4 py-2.5 font-medium">Plan</th>
                    <th className="px-4 py-2.5 font-medium">Source</th>
                    <th className="px-5 py-2.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.recentTenants.map((t) => (
                    <tr key={t.tenantId} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">{t.organizationName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{t.primaryDomain}</div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">{t.planName}</td>
                      <td className="px-4 py-3 text-slate-500">
                        {t.source === 'client_api' ? 'Client API' : 'Local admin'}
                      </td>
                      <td className="px-5 py-3">
                        <StatusText status={t.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Recent Administrative Activity</h2>
              <p className="text-xs text-slate-500">Immutable security & platform audit trail</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('audit')}
              className="text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
            >
              Audit logs
            </button>
          </div>
          {loading ? (
            <TableSkeleton rows={4} cols={3} />
          ) : !data?.recentActivities.length ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500">
              No administrative activities logged yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.recentActivities.slice(0, 6).map((act) => (
                <div key={act.id} className="flex items-start justify-between gap-4 px-5 py-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900 truncate">{act.action}</p>
                    <p className="text-slate-500 truncate mt-0.5">
                      {act.adminEmail}
                      {act.targetId ? ` · ${act.targetId}` : ''}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <StatusText status={act.result} />
                    <p className="font-mono text-[11px] text-slate-400 mt-0.5 tabular-nums">
                      {formatDateTime(act.createdAt)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
