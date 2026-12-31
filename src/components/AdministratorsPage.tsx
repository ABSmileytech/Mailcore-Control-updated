import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Shield, X } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser } from '../types/admin.ts';
import { ErrorBanner, NoticeBanner, StatusText, TableSkeleton, formatDateTime } from './StatusText.tsx';

interface AdminAccountRow {
  id: number;
  email: string;
  fullName: string;
  status: string;
  mfaEnabled: boolean;
  failedLoginAttempts: number;
  lastLoginAt: string | null;
  lastLoginIp: string | null;
  roleId: number;
  roleCode: string;
  roleName: string;
  activeSessionCount: number;
}

interface RoleRow {
  id: number;
  code: string;
  name: string;
  description: string;
  rank: number;
  permissionCodes: string[];
}

interface PermissionRow {
  id: number;
  code: string;
  category: string;
  description: string;
}

export function AdministratorsPage({ currentAdmin }: { currentAdmin: AdminUser }) {
  const canWrite = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('admins.write');
  const [tab, setTab] = useState<'accounts' | 'roles'>('accounts');
  const [admins, setAdmins] = useState<AdminAccountRow[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [permissions, setPermissions] = useState<PermissionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [issuedReset, setIssuedReset] = useState<{ email: string; token: string; expiresAt: string } | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    fullName: '',
    email: '',
    password: '',
    roleId: 0,
  });

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      const [aRes, rRes] = await Promise.all([
        apiRequest<{ administrators: AdminAccountRow[] }>('/api/admin/administrators'),
        apiRequest<{ roles: RoleRow[]; permissions: PermissionRow[] }>('/api/admin/roles'),
      ]);
      setAdmins(aRes.administrators);
      setRoles(rRes.roles);
      setPermissions(rRes.permissions);
      if (rRes.roles.length > 0 && !form.roleId) {
        setForm((prev) => ({ ...prev, roleId: rRes.roles[rRes.roles.length - 1].id }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load administrators.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/api/admin/administrators', {
        method: 'POST',
        body: JSON.stringify({
          fullName: form.fullName,
          email: form.email,
          roleId: form.roleId,
          password: form.password.trim() || undefined,
        }),
      });
      setNotice(`Administrator ${form.email} created.`);
      setShowCreate(false);
      setForm({ fullName: '', email: '', password: '', roleId: roles[0]?.id || 0 });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create administrator.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(adminId: number, roleId: number) {
    setError(null);
    try {
      await apiRequest(`/api/admin/administrators/${adminId}`, {
        method: 'PATCH',
        body: JSON.stringify({ roleId }),
      });
      setNotice('Administrator role updated.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to change role.');
    }
  }

  async function handleToggleStatus(row: AdminAccountRow) {
    setError(null);
    const next = row.status === 'active' ? 'disabled' : 'active';
    try {
      await apiRequest(`/api/admin/administrators/${row.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      setNotice(`${row.email} is now ${next}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update administrator status.');
    }
  }

  async function handleRevokeSessions(row: AdminAccountRow) {
    setError(null);
    try {
      await apiRequest(`/api/admin/administrators/${row.id}/sessions/revoke`, { method: 'POST' });
      setNotice(`All active sessions revoked for ${row.email}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke sessions.');
    }
  }

  async function handleIssueResetToken(row: AdminAccountRow) {
    setError(null);
    try {
      const res = await apiRequest<{ email: string; token: string; expiresAt: string }>(
        `/api/admin/administrators/${row.id}/reset-link`,
        { method: 'POST' },
      );
      setIssuedReset(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to issue recovery token.');
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Administrators & RBAC</h1>
          <p className="mt-1 text-sm text-slate-500">
            Independent administrator accounts isolated from customer webmail credentials, sessions, and authentication cookies.
          </p>
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Add Administrator
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {issuedReset && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="font-semibold">Single-use recovery token generated for {issuedReset.email}</p>
              <p className="mt-1 text-amber-800">
                Share this token securely out-of-band. It expires at {formatDateTime(issuedReset.expiresAt)} and will not be shown again.
              </p>
              <p className="mt-2 font-mono rounded bg-white border border-amber-200 px-3 py-1.5 select-all break-all">
                {issuedReset.token}
              </p>
            </div>
            <button type="button" onClick={() => setIssuedReset(null)} className="text-amber-700 hover:text-amber-950">
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1">
        <button
          type="button"
          onClick={() => setTab('accounts')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            tab === 'accounts' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Admin Accounts ({admins.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('roles')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            tab === 'roles' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Role Permissions Matrix ({roles.length})
        </button>
      </div>

      {tab === 'accounts' && (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          {loading ? (
            <TableSkeleton rows={3} cols={6} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="px-5 py-3 font-medium">Administrator</th>
                    <th className="px-4 py-3 font-medium">Role</th>
                    <th className="px-4 py-3 font-medium">MFA</th>
                    <th className="px-4 py-3 font-medium">Sessions</th>
                    <th className="px-4 py-3 font-medium">Last login</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-5 py-3 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {admins.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">{row.fullName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{row.email}</div>
                      </td>
                      <td className="px-4 py-3">
                        {canWrite && row.id !== currentAdmin.id ? (
                          <select
                            value={row.roleId}
                            onChange={(e) => handleRoleChange(row.id, Number(e.target.value))}
                            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                          >
                            {roles.map((r) => (
                              <option key={r.id} value={r.id}>{r.name}</option>
                            ))}
                          </select>
                        ) : (
                          <span className="text-slate-800 font-medium">{row.roleName}</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={row.mfaEnabled ? 'text-emerald-700 font-medium' : 'text-amber-700'}>
                          {row.mfaEnabled ? 'Enabled' : 'Not enrolled'}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-700">{row.activeSessionCount}</td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-500">
                        {formatDateTime(row.lastLoginAt)}
                      </td>
                      <td className="px-4 py-3">
                        <StatusText status={row.status} />
                      </td>
                      <td className="px-5 py-3 text-right">
                        {canWrite && (
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => handleIssueResetToken(row)}
                              className="text-xs font-medium text-blue-700 hover:text-blue-900 whitespace-nowrap"
                            >
                              Reset token
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRevokeSessions(row)}
                              className="text-xs font-medium text-slate-700 hover:text-slate-950 whitespace-nowrap"
                            >
                              Revoke sessions
                            </button>
                            {row.id !== currentAdmin.id && (
                              <button
                                type="button"
                                onClick={() => handleToggleStatus(row)}
                                className={`text-xs font-medium whitespace-nowrap ${
                                  row.status === 'active' ? 'text-red-700 hover:text-red-900' : 'text-emerald-700 hover:text-emerald-900'
                                }`}
                              >
                                {row.status === 'active' ? 'Disable' : 'Enable'}
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'roles' && (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Permission</th>
                  {roles.map((r) => (
                    <th key={r.id} className="px-4 py-3 font-medium text-center whitespace-nowrap">
                      {r.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {permissions.map((perm) => (
                  <tr key={perm.id} className="hover:bg-slate-50/70">
                    <td className="px-5 py-2.5">
                      <div className="font-mono font-medium text-slate-900">{perm.code}</div>
                      <div className="text-[11px] text-slate-500">{perm.description}</div>
                    </td>
                    {roles.map((r) => {
                      const allowed = r.permissionCodes.includes(perm.code);
                      return (
                        <td key={r.id} className="px-4 py-2.5 text-center">
                          {allowed ? (
                            <Shield className="w-4 h-4 text-emerald-600 mx-auto" aria-label="Allowed" />
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
          <form onSubmit={handleCreate} className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4">
            <h2 className="text-base font-semibold text-slate-900">Create Administrator Account</h2>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Full name</label>
              <input
                required
                value={form.fullName}
                onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Email address</label>
              <input
                required
                type="email"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Assigned role</label>
              <select
                value={form.roleId}
                onChange={(e) => setForm({ ...form, roleId: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Initial password (optional for Google SSO admins)</label>
              <input
                type="password"
                minLength={10}
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                placeholder="Min 10 characters"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button type="button" onClick={() => setShowCreate(false)} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700">
                Cancel
              </button>
              <button type="submit" disabled={busy} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white">
                {busy ? 'Creating…' : 'Create Admin'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
