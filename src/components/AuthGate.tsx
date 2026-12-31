import { useEffect, useState, type FormEvent } from 'react';
import { ShieldCheck } from 'lucide-react';
import { apiRequest, setSessionToken } from '../lib/api.ts';
import type { AdminUser } from '../types/admin.ts';
import { ErrorBanner, NoticeBanner } from './StatusText.tsx';

interface AuthStatus {
  initialized: boolean;
  needsBootstrap: boolean;
  requiresBootstrapPasscode: boolean;
}

type AuthMode = 'login' | 'bootstrap' | 'mfa' | 'reset_request' | 'reset_confirm';

export function AuthGate({ onAuthenticated }: { onAuthenticated: (admin: AdminUser) => void }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [mode, setMode] = useState<AuthMode>('login');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [passcode, setPasscode] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [resetToken, setResetToken] = useState('');

  useEffect(() => {
    apiRequest<AuthStatus>('/api/admin/auth/status')
      .then((res) => {
        if (!res || typeof res.needsBootstrap !== 'boolean') {
          throw new Error('Authentication status returned an unexpected response.');
        }
        setStatus(res);
        setMode(res.needsBootstrap ? 'bootstrap' : 'login');
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Unable to reach authentication service.');
      })
      .finally(() => setLoading(false));
  }, []);

  async function handleBootstrap(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ token: string; admin: AdminUser }>('/api/admin/auth/bootstrap', {
        method: 'POST',
        body: JSON.stringify({ email, fullName, password, passcode: passcode || undefined }),
      });
      setSessionToken(res.token);
      onAuthenticated(res.admin);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Setup failed.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        mfaRequired: boolean;
        challengeToken?: string;
        token?: string;
        admin?: AdminUser;
      }>('/api/admin/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (res.mfaRequired && res.challengeToken) {
        setChallengeToken(res.challengeToken);
        setTotpCode('');
        setMode('mfa');
      } else if (res.token && res.admin) {
        setSessionToken(res.token);
        onAuthenticated(res.admin);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMfaVerify(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ token: string; admin: AdminUser }>('/api/admin/auth/login/mfa', {
        method: 'POST',
        body: JSON.stringify({ challengeToken, code: totpCode }),
      });
      setSessionToken(res.token);
      onAuthenticated(res.admin);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid authenticator code.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetRequest(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/admin/auth/password-reset/request', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      setNotice(res.message);
      setMode('reset_confirm');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to request password recovery.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetConfirm(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/admin/auth/password-reset/confirm', {
        method: 'POST',
        body: JSON.stringify({ token: resetToken, newPassword: password }),
      });
      setNotice(res.message);
      setPassword('');
      setResetToken('');
      setMode('login');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col lg:flex-row">
      {/* Left Brand Column */}
      <div className="hidden lg:flex lg:w-[440px] shrink-0 flex-col justify-between bg-slate-900 p-10 text-white">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600">
              <ShieldCheck className="h-4 w-4 text-white" aria-hidden="true" />
            </div>
            <span className="text-lg font-semibold tracking-tight">Mailcore Control</span>
          </div>
          <h1 className="mt-12 text-3xl font-semibold leading-tight tracking-tight text-balance">
            Independent governance for your multi-tenant webmail platform.
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-slate-300">
            Administer tenants, configure Free plan mailbox limits, issue signed licences, monitor versioned API integration, and audit every privileged operation in complete isolation from the customer-facing application.
          </p>
        </div>

        <div className="space-y-4 border-t border-slate-800 pt-6 text-xs text-slate-400">
          <div className="flex justify-between">
            <span>Database isolation</span>
            <span className="text-slate-200 font-medium">Dedicated PostgreSQL</span>
          </div>
          <div className="flex justify-between">
            <span>Authentication domain</span>
            <span className="text-slate-200 font-medium">Independent admin realm</span>
          </div>
          <div className="flex justify-between">
            <span>Client communication</span>
            <span className="text-slate-200 font-medium">HMAC-SHA256 / v1 REST API</span>
          </div>
        </div>
      </div>

      {/* Right Auth Form Column */}
      <div className="flex flex-1 items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-md">
          <div className="mb-6 flex items-center gap-2 lg:hidden">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900">
              <ShieldCheck className="h-4 w-4 text-white" aria-hidden="true" />
            </div>
            <span className="text-base font-semibold tracking-tight text-slate-900">Mailcore Control</span>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-7">
            {loading ? (
              <div className="space-y-4 py-8">
                <div className="h-5 w-48 rounded bg-slate-100" />
                <div className="h-4 w-full rounded bg-slate-100" />
                <div className="h-10 w-full rounded bg-slate-100" />
                <div className="h-10 w-full rounded bg-slate-100" />
              </div>
            ) : (
              <>
                <div className="mb-6">
                  <h2 className="text-xl font-semibold tracking-tight text-slate-900">
                    {mode === 'bootstrap' && 'Claim Super Administrator'}
                    {mode === 'login' && 'Administrator Sign In'}
                    {mode === 'mfa' && 'Two-Factor Verification'}
                    {mode === 'reset_request' && 'Recover Admin Access'}
                    {mode === 'reset_confirm' && 'Enter Recovery Token'}
                  </h2>
                  <p className="mt-1.5 text-sm text-slate-500">
                    {mode === 'bootstrap' && 'No administrator exists yet. Create the initial Super Administrator account to lock platform setup.'}
                    {mode === 'login' && 'Restricted console. Customer webmail accounts are not accepted here.'}
                    {mode === 'mfa' && 'Enter the 6-digit code from your authenticator app to complete sign-in.'}
                    {mode === 'reset_request' && 'Submit your administrator email to log a password recovery request.'}
                    {mode === 'reset_confirm' && 'Paste the single-use recovery token issued by a Super Administrator and choose a new password.'}
                  </p>
                </div>

                {error && <div className="mb-4"><ErrorBanner message={error} onDismiss={() => setError(null)} /></div>}
                {notice && <div className="mb-4"><NoticeBanner message={notice} onDismiss={() => setNotice(null)} /></div>}

                {mode === 'bootstrap' && (
                  <form onSubmit={handleBootstrap} className="space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Full name</label>
                      <input
                        type="text"
                        required
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="Alex Morgan"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Administrator email</label>
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="admin@yourdomain.com"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Password (min 10 characters)</label>
                      <input
                        type="password"
                        required
                        minLength={10}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Create a strong password"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    {status?.requiresBootstrapPasscode && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1.5">Bootstrap passcode</label>
                        <input
                          type="password"
                          required
                          value={passcode}
                          onChange={(e) => setPasscode(e.target.value)}
                          placeholder="Server bootstrap passcode"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                        />
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60"
                    >
                      {submitting ? 'Creating Super Admin…' : 'Create Super Administrator'}
                    </button>
                  </form>
                )}

                {mode === 'login' && (
                  <form onSubmit={handleLogin} className="space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Administrator email</label>
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="admin@yourdomain.com"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="block text-xs font-medium text-slate-700">Password</label>
                        <button
                          type="button"
                          onClick={() => {
                            setError(null);
                            setNotice(null);
                            setMode('reset_request');
                          }}
                          className="text-xs font-medium text-blue-700 hover:text-blue-800"
                        >
                          Forgot password?
                        </button>
                      </div>
                      <input
                        type="password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Enter password"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60"
                    >
                      {submitting ? 'Verifying…' : 'Sign In'}
                    </button>
                  </form>
                )}

                {mode === 'mfa' && (
                  <form onSubmit={handleMfaVerify} className="space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">6-digit authenticator code</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2.5 text-center font-mono text-lg tracking-[0.3em] text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60"
                    >
                      {submitting ? 'Verifying…' : 'Verify & Continue'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode('login')}
                      className="w-full text-xs font-medium text-slate-600 hover:text-slate-900"
                    >
                      Back to sign in
                    </button>
                  </form>
                )}

                {mode === 'reset_request' && (
                  <form onSubmit={handleResetRequest} className="space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Administrator email</label>
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="admin@yourdomain.com"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60"
                    >
                      {submitting ? 'Submitting…' : 'Request Recovery'}
                    </button>
                    <div className="flex items-center justify-between text-xs">
                      <button type="button" onClick={() => setMode('login')} className="text-slate-600 hover:text-slate-900">
                        Back to sign in
                      </button>
                      <button type="button" onClick={() => setMode('reset_confirm')} className="text-blue-700 hover:text-blue-800 font-medium">
                        Have a token?
                      </button>
                    </div>
                  </form>
                )}

                {mode === 'reset_confirm' && (
                  <form onSubmit={handleResetConfirm} className="space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">Single-use recovery token</label>
                      <input
                        type="text"
                        required
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                        placeholder="Paste token"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">New password (min 10 characters)</label>
                      <input
                        type="password"
                        required
                        minLength={10}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Choose a new strong password"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60"
                    >
                      {submitting ? 'Updating Password…' : 'Set New Password'}
                    </button>
                    <button type="button" onClick={() => setMode('login')} className="w-full text-xs font-medium text-slate-600 hover:text-slate-900">
                      Back to sign in
                    </button>
                  </form>
                )}

              </>
            )}
          </div>
          <p className="mt-4 text-center text-xs text-slate-500">
            Protected with salted scrypt password hashing, TOTP MFA, session expiration, and audit logging.
          </p>
        </div>
      </div>
    </div>
  );
}
