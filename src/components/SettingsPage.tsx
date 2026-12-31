import { useEffect, useState, type FormEvent } from 'react';
import { ShieldCheck } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser } from '../types/admin.ts';
import { ErrorBanner, NoticeBanner } from './StatusText.tsx';

export function SettingsPage({
  currentAdmin,
  onAdminUpdated,
}: {
  currentAdmin: AdminUser;
  onAdminUpdated: (next: AdminUser) => void;
}) {
  const canWrite = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('settings.write');

  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [ipText, setIpText] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // TOTP MFA management for current admin
  const [mfaSetup, setMfaSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);

  async function loadSettings() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ settings: Record<string, unknown> }>('/api/admin/settings');
      setSettings(res.settings);
      const cidrs = Array.isArray(res.settings['ip_allowlist_cidrs'])
        ? (res.settings['ip_allowlist_cidrs'] as string[])
        : [];
      setIpText(cidrs.join('\n'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load settings.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSettings();
  }, []);

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const cidrs = ipText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const payload = {
        client_api_base_url: String(settings['client_api_base_url'] || ''),
        session_timeout_minutes: Number(settings['session_timeout_minutes'] || 60),
        max_failed_login_attempts: Number(settings['max_failed_login_attempts'] || 5),
        lockout_minutes: Number(settings['lockout_minutes'] || 15),
        ip_allowlist_enabled: Boolean(settings['ip_allowlist_enabled']),
        ip_allowlist_cidrs: cidrs,
        provisioning_grace_period_hours: Number(settings['provisioning_grace_period_hours'] || 48),
        api_timeout_ms: Number(settings['api_timeout_ms'] || 8000),
        api_retry_max_attempts: Number(settings['api_retry_max_attempts'] || 5),
        mfa_required_for_super_admin: Boolean(settings['mfa_required_for_super_admin']),
      };
      const res = await apiRequest<{ settings: Record<string, unknown> }>('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setSettings(res.settings);
      setNotice('Platform settings saved and logged to the audit trail.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  }

  async function handleStartMfa() {
    setMfaBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{ secret: string; otpauthUri: string }>('/api/admin/auth/mfa/setup', {
        method: 'POST',
      });
      setMfaSetup(res);
      setMfaCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start MFA enrollment.');
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleConfirmMfa(e: FormEvent) {
    e.preventDefault();
    setMfaBusy(true);
    setError(null);
    try {
      await apiRequest('/api/admin/auth/mfa/enable', {
        method: 'POST',
        body: JSON.stringify({ code: mfaCode }),
      });
      setNotice('Multi-factor authentication enabled for your account.');
      setMfaSetup(null);
      setMfaCode('');
      onAdminUpdated({ ...currentAdmin, mfaEnabled: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleDisableMfa(e: FormEvent) {
    e.preventDefault();
    setMfaBusy(true);
    setError(null);
    try {
      await apiRequest('/api/admin/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ code: mfaCode }),
      });
      setNotice('Multi-factor authentication disabled for your account.');
      setMfaCode('');
      onAdminUpdated({ ...currentAdmin, mfaEnabled: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to disable MFA.');
    } finally {
      setMfaBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Platform Settings & Security</h1>
        <p className="mt-1 text-sm text-slate-500">
          Configure session expiration, login lockout policies, IP allowlists, client API endpoints, and your personal TOTP MFA enrollment.
        </p>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* Personal MFA Enrollment Card */}
      <div className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-slate-800" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">Your Multi-Factor Authentication (TOTP)</h2>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Status: <span className={currentAdmin.mfaEnabled ? 'font-semibold text-emerald-700' : 'font-semibold text-amber-700'}>
                {currentAdmin.mfaEnabled ? 'Enabled' : 'Not enrolled'}
              </span>
            </p>
          </div>
          {!currentAdmin.mfaEnabled && !mfaSetup && (
            <button
              type="button"
              disabled={mfaBusy}
              onClick={handleStartMfa}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap"
            >
              Enroll Authenticator App
            </button>
          )}
        </div>

        {mfaSetup && (
          <form onSubmit={handleConfirmMfa} className="mt-5 pt-5 border-t border-slate-200 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <p className="font-medium text-slate-700 mb-1">Base32 Secret Key (enter manually in authenticator app)</p>
                <p className="font-mono rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 select-all break-all">
                  {mfaSetup.secret}
                </p>
              </div>
              <div>
                <p className="font-medium text-slate-700 mb-1">OTPAuth URI</p>
                <p className="font-mono rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 select-all break-all text-[11px]">
                  {mfaSetup.otpauthUri}
                </p>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Verify 6-digit code</label>
                <input
                  required
                  maxLength={6}
                  pattern="[0-9]{6}"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  className="w-40 rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tracking-widest text-center"
                />
              </div>
              <button type="submit" disabled={mfaBusy} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white">
                {mfaBusy ? 'Verifying…' : 'Confirm & Enable MFA'}
              </button>
              <button type="button" onClick={() => setMfaSetup(null)} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700">
                Cancel
              </button>
            </div>
          </form>
        )}

        {currentAdmin.mfaEnabled && (
          <form onSubmit={handleDisableMfa} className="mt-4 pt-4 border-t border-slate-100 flex flex-col sm:flex-row sm:items-end gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Current 6-digit code to disable MFA</label>
              <input
                required
                maxLength={6}
                pattern="[0-9]{6}"
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-40 rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tracking-widest text-center"
              />
            </div>
            <button type="submit" disabled={mfaBusy} className="rounded-lg border border-red-300 bg-white px-4 py-2 text-xs font-medium text-red-700 hover:bg-red-50">
              Disable MFA
            </button>
          </form>
        )}
      </div>

      {/* Global Platform Settings */}
      <form onSubmit={handleSaveSettings} className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="border-b border-slate-100 pb-3">
          <h2 className="text-sm font-semibold text-slate-900">Global Platform Policy</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {canWrite ? 'Changes take effect immediately across all administrative sessions and API calls.' : 'Read-only view. Super Administrator permission required to modify settings.'}
          </p>
        </div>

        {loading ? (
          <div className="h-32 rounded-lg bg-slate-50" />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1">Client webmail backend API base URL</label>
              <input
                disabled={!canWrite}
                value={String(settings['client_api_base_url'] || '')}
                onChange={(e) => setSettings({ ...settings, client_api_base_url: e.target.value })}
                placeholder="https://api.your-webmail-app.com"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Session timeout (minutes)</label>
              <input
                type="number"
                min={5}
                max={1440}
                disabled={!canWrite}
                value={Number(settings['session_timeout_minutes'] ?? 60)}
                onChange={(e) => setSettings({ ...settings, session_timeout_minutes: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Provisioning grace period (hours)</label>
              <input
                type="number"
                min={1}
                max={720}
                disabled={!canWrite}
                value={Number(settings['provisioning_grace_period_hours'] ?? 48)}
                onChange={(e) => setSettings({ ...settings, provisioning_grace_period_hours: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Max failed login attempts</label>
              <input
                type="number"
                min={3}
                max={20}
                disabled={!canWrite}
                value={Number(settings['max_failed_login_attempts'] ?? 5)}
                onChange={(e) => setSettings({ ...settings, max_failed_login_attempts: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Lockout duration (minutes)</label>
              <input
                type="number"
                min={1}
                max={1440}
                disabled={!canWrite}
                value={Number(settings['lockout_minutes'] ?? 15)}
                onChange={(e) => setSettings({ ...settings, lockout_minutes: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Client API timeout (ms)</label>
              <input
                type="number"
                min={1000}
                max={30000}
                disabled={!canWrite}
                value={Number(settings['api_timeout_ms'] ?? 8000)}
                onChange={(e) => setSettings({ ...settings, api_timeout_ms: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Sync queue max retries</label>
              <input
                type="number"
                min={1}
                max={15}
                disabled={!canWrite}
                value={Number(settings['api_retry_max_attempts'] ?? 5)}
                onChange={(e) => setSettings({ ...settings, api_retry_max_attempts: Number(e.target.value) })}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums disabled:bg-slate-50"
              />
            </div>

            <div className="md:col-span-2 border-t border-slate-100 pt-4 space-y-3">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  disabled={!canWrite}
                  checked={Boolean(settings['ip_allowlist_enabled'])}
                  onChange={(e) => setSettings({ ...settings, ip_allowlist_enabled: e.target.checked })}
                />
                <span>Enable IPv4 / CIDR restriction for admin console access</span>
              </label>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Allowed IP addresses or CIDR ranges (one per line)</label>
                <textarea
                  rows={3}
                  disabled={!canWrite}
                  value={ipText}
                  onChange={(e) => setIpText(e.target.value)}
                  placeholder="203.0.113.0/24"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono disabled:bg-slate-50"
                />
              </div>
              <label className="flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  disabled={!canWrite}
                  checked={Boolean(settings['mfa_required_for_super_admin'])}
                  onChange={(e) => setSettings({ ...settings, mfa_required_for_super_admin: e.target.checked })}
                />
                <span>Require MFA policy flag for Super Administrator accounts</span>
              </label>
            </div>
          </div>
        )}

        {canWrite && (
          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-slate-900 px-5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {saving ? 'Saving…' : 'Save Platform Settings'}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
