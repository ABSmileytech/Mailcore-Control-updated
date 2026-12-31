import { useEffect, useState } from 'react';
import { Download, Search, X } from 'lucide-react';
import { apiRequest, getSessionToken } from '../lib/api.ts';
import type { AuditLogRow } from '../types/admin.ts';
import { ErrorBanner, StatusText, TableSkeleton, formatDateTime } from './StatusText.tsx';

export function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [resultFilter, setResultFilter] = useState('all');
  const [selected, setSelected] = useState<AuditLogRow | null>(null);

  async function loadLogs(q = search, r = resultFilter) {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (q.trim()) qs.set('search', q.trim());
      if (r !== 'all') qs.set('result', r);
      const res = await apiRequest<{ logs: AuditLogRow[] }>(`/api/admin/audit-logs?${qs.toString()}`);
      setLogs(res.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load audit logs.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadLogs('', 'all');
  }, []);

  async function handleExportCsv() {
    setError(null);
    try {
      const token = getSessionToken();
      const res = await fetch('/api/admin/audit-logs/export', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error('CSV export failed.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mailcore-audit-logs.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export CSV.');
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Immutable Audit Logs</h1>
          <p className="mt-1 text-sm text-slate-500">
            Append-only ledger of administrator logins, tenant lifecycle events, subscription/licence changes, role updates, and API failures.
          </p>
        </div>
        <button
          type="button"
          onClick={handleExportCsv}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          Export CSV
        </button>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              void loadLogs(e.target.value, resultFilter);
            }}
            placeholder="Search by action, admin email, or target ID"
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
          {['all', 'success', 'failure', 'denied'].map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => {
                setResultFilter(r);
                void loadLogs(search, r);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize whitespace-nowrap ${
                resultFilter === r ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {loading ? (
          <TableSkeleton rows={6} cols={5} />
        ) : logs.length === 0 ? (
          <div className="px-5 py-10 text-center text-xs text-slate-500">No audit entries match the current filter.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Timestamp</th>
                  <th className="px-4 py-3 font-medium">Administrator</th>
                  <th className="px-4 py-3 font-medium">Action</th>
                  <th className="px-4 py-3 font-medium">Target / IP</th>
                  <th className="px-5 py-3 font-medium text-right">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((log) => (
                  <tr
                    key={log.id}
                    onClick={() => setSelected(log)}
                    className="hover:bg-slate-50/70 cursor-pointer"
                  >
                    <td className="px-5 py-2.5 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {formatDateTime(log.createdAt)}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{log.adminEmail}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-slate-800">{log.action}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-slate-500">
                      {log.targetType}
                      {log.targetId ? `:${log.targetId}` : ''}
                      {log.ipAddress ? ` · ${log.ipAddress}` : ''}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <StatusText status={log.result} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-mono">{selected.action}</h2>
                <p className="text-xs text-slate-500 mt-0.5">{formatDateTime(selected.createdAt)} · {selected.adminEmail}</p>
              </div>
              <button type="button" onClick={() => setSelected(null)} className="text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <div className="rounded-lg bg-slate-900 p-4 text-xs font-mono text-slate-200 overflow-x-auto">
              <pre>{JSON.stringify(selected, null, 2)}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
