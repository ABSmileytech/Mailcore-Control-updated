import { useEffect, useState, type FormEvent } from 'react';
import { Activity, Play, RefreshCw, RotateCcw } from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type { AdminUser } from '../types/admin.ts';
import { ErrorBanner, NoticeBanner, StatusText, TableSkeleton, formatDateTime } from './StatusText.tsx';

interface CredentialRow {
  id: number;
  name: string;
  keyId: string;
  direction: string;
  scopes: string[];
  status: string;
  secretFingerprint: string;
  lastUsedAt: string | null;
}

interface ApiLogRow {
  id: number;
  direction: string;
  method: string;
  endpoint: string;
  tenantId: string | null;
  statusCode: number;
  latencyMs: number;
  idempotencyKey: string | null;
  keyId: string | null;
  errorMessage: string | null;
  createdAt: string;
}

interface QueueRow {
  id: number;
  eventType: string;
  tenantId: string | null;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  nextRetryAt: string;
  createdAt: string;
}

interface JwtConfig {
  algorithm: string;
  keyId: string;
  issuer: string;
  audience: string;
  publicKeyPem: string;
  publicKeyFingerprint: string;
  ephemeral: boolean;
}

interface OverviewPayload {
  clientApiConfigured: boolean;
  clientApiBaseUrl: string | null;
  lastSuccessfulSync: string | null;
  inboundKeyId: string;
  jwtConfig?: JwtConfig | null;
  jwtConfigError?: string | null;
  credentials: CredentialRow[];
  logs: ApiLogRow[];
  syncQueue: QueueRow[];
}

const API_ENDPOINTS_DOC = [
  {
    method: 'GET',
    path: '/api/v1/platform/health',
    summary: 'Connectivity, service identity, and API version health check.',
    response: `{ "status": "healthy", "service": "mailcore-super-admin", "apiVersion": "v1", "timestamp": "2026-12-31T01:30:00.000Z" }`,
  },
  {
    method: 'GET',
    path: '/api/v1/platform/plans',
    summary: 'Returns all active public subscription plans, pricing, limits, and feature flags for MailHarbor live sync.',
    response: `{ "plans": [{ "code": "free", "name": "Free Plan", "maxUsers": 1, "maxPrimaryMailboxes": 1, "maxConnectedAccounts": 3, "maxTotalMailboxes": 4 }] }`,
  },
  {
    method: 'POST',
    path: '/api/v1/platform/tenants',
    summary: 'Idempotent tenant provisioning. Assigns default Free plan, issues active licence, and returns signed entitlement.',
    request: `{ "tenantId": "tnt_01hxyz", "organizationName": "Acme Corp", "primaryDomain": "acme.com", "contactEmail": "owner@acme.com" }`,
    response: `{ "idempotent": false, "tenant": { "tenantId": "tnt_01hxyz", "status": "active" }, "licence": { "licenceKey": "MC-...", "signature": "..." }, "entitlement": { "planCode": "free", "maxUsers": 1, "maxPrimaryMailboxes": 1, "maxConnectedAccounts": 3, "maxTotalMailboxes": 4, "version": 1, "signature": "..." } }`,
  },
  {
    method: 'GET',
    path: '/api/v1/platform/tenants/{tenantId}',
    summary: 'Retrieves tenant status, active subscription, licence, and latest signed entitlement.',
    response: `{ "tenant": { ... }, "subscription": { ... }, "licence": { ... }, "entitlement": { ... } }`,
  },
  {
    method: 'PATCH',
    path: '/api/v1/platform/tenants/{tenantId}/status',
    summary: 'Synchronizes suspension, reactivation, or grace period status without deleting customer mailbox data.',
    request: `{ "status": "suspended", "reason": "Security hold" }`,
    response: `{ "tenant": { "tenantId": "tnt_01hxyz", "status": "suspended" } }`,
  },
  {
    method: 'PUT',
    path: '/api/v1/platform/tenants/{tenantId}/subscription',
    summary: 'Applies or synchronizes subscription plan changes and emits a new versioned signed entitlement.',
    request: `{ "planCode": "free", "status": "active" }`,
    response: `{ "subscription": { ... }, "entitlement": { "version": 2, "signature": "..." } }`,
  },
  {
    method: 'GET / POST',
    path: '/api/v1/platform/tenants/{tenantId}/usage',
    summary: 'Reads or pushes aggregate user counts, mailbox counts, and storage usage (never email contents or passwords).',
    request: `{ "userCount": 1, "primaryMailboxCount": 1, "connectedMailboxCount": 2, "storageUsedMb": 412 }`,
    response: `{ "ok": true, "tenantId": "tnt_01hxyz", "lastSyncedAt": "..." }`,
  },
  {
    method: 'POST',
    path: '/api/v1/platform/licences/validate',
    summary: 'Verifies licence status, expiration, and HMAC-SHA256 entitlement signature integrity.',
    request: `{ "licenceKey": "MC-XXXX-XXXX-XXXX-XXXX" }`,
    response: `{ "valid": true, "status": "active", "signatureVerified": true, "tenantId": "tnt_01hxyz" }`,
  },
];

export function IntegrationsPage({ currentAdmin }: { currentAdmin: AdminUser }) {
  const canManage = currentAdmin.roleCode === 'super_admin' || currentAdmin.permissions.includes('integrations.manage');
  const [tab, setTab] = useState<'monitoring' | 'simulator' | 'docs'>('monitoring');
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [simForm, setSimForm] = useState({
    tenantId: '',
    organizationName: 'Harborview Logistics',
    primaryDomain: 'harborview.example.org',
    contactEmail: 'ops@harborview.example.org',
    idempotencyKey: '',
  });
  const [simOutput, setSimOutput] = useState<Record<string, unknown> | null>(null);
  const [jwtTestOutput, setJwtTestOutput] = useState<Record<string, unknown> | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  async function handleTestJwtRoundtrip() {
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<Record<string, unknown>>('/api/admin/integrations/test-jwt-roundtrip', {
        method: 'POST',
        body: JSON.stringify({ method: 'PUT', path: '/api/v1/platform/tenants/demo/subscription' }),
      });
      setJwtTestOutput(res);
      setNotice('Asymmetric JWT signed and verified against active public key (matching MailHarbor contract).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to test asymmetric JWT.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyPublicKey() {
    if (!data?.jwtConfig?.publicKeyPem) return;
    try {
      await navigator.clipboard.writeText(data.jwtConfig.publicKeyPem);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      setError('Unable to copy automatically — select the PEM block and copy manually.');
    }
  }

  async function loadOverview() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<OverviewPayload>('/api/admin/integrations/overview');
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load integration overview.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadOverview();
  }, []);

  async function handleProbe() {
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{ result: { ok: boolean; statusCode: number; error?: string; latencyMs: number } }>(
        '/api/admin/integrations/probe',
        { method: 'POST' },
      );
      if (res.result.ok) {
        setNotice(`Client API responded HTTP ${res.result.statusCode} in ${res.result.latencyMs}ms.`);
      } else {
        setError(res.result.error || `Probe returned status ${res.result.statusCode}.`);
      }
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Probe failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRetry(queueId: number) {
    setError(null);
    try {
      const res = await apiRequest<{ result: { ok: boolean; error?: string } }>(
        `/api/admin/integrations/sync-queue/${queueId}/retry`,
        { method: 'POST' },
      );
      if (res.result.ok) {
        setNotice(`Queue item #${queueId} delivered successfully.`);
      } else {
        setError(`Retry attempt failed: ${res.result.error || 'Client API unavailable'}`);
      }
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry failed.');
    }
  }

  async function handleSimulateSignedCall(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<Record<string, unknown>>('/api/admin/integrations/simulate-signed-call', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: simForm.tenantId.trim() || undefined,
          organizationName: simForm.organizationName,
          primaryDomain: simForm.primaryDomain,
          contactEmail: simForm.contactEmail,
          idempotencyKey: simForm.idempotencyKey.trim() || undefined,
        }),
      });
      setSimOutput(res);
      setNotice('Executed live HMAC-SHA256 signed POST /api/v1/platform/tenants request with nonce and idempotency verification.');
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Signed request test failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">API Integration & Monitoring</h1>
          <p className="mt-1 text-sm text-slate-500">
            Versioned server-to-server integration contract, signed request logs, synchronization queue, and deployment documentation.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={loadOverview}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
          {canManage && (
            <button
              type="button"
              disabled={busy}
              onClick={handleProbe}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-60"
            >
              <Activity className="w-3.5 h-3.5" aria-hidden="true" />
              Probe Client API
            </button>
          )}
        </div>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1">
        <button
          type="button"
          onClick={() => setTab('monitoring')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            tab === 'monitoring' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Monitoring & Queue
        </button>
        <button
          type="button"
          onClick={() => setTab('simulator')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            tab === 'simulator' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Signed Provisioning Tester
        </button>
        <button
          type="button"
          onClick={() => setTab('docs')}
          className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            tab === 'docs' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          API Docs & Env Guide
        </button>
      </div>

      {tab === 'monitoring' && (
        <div className="space-y-6">
          {/* Status Summary */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">Client API endpoint</div>
              <div className="mt-1.5 text-sm font-medium text-slate-900 truncate font-mono">
                {data?.clientApiBaseUrl || 'Not configured in settings / env'}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">Last successful sync</div>
              <div className="mt-1.5 text-sm font-medium text-slate-900 font-mono tabular-nums">
                {data?.lastSuccessfulSync ? formatDateTime(data.lastSuccessfulSync) : 'No successful sync yet'}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="text-xs text-slate-500">Outbound MailHarbor JWT</div>
              <div className="mt-1.5 text-sm font-medium text-slate-900 font-mono truncate">
                {data?.jwtConfig ? `${data.jwtConfig.algorithm} · ${data.jwtConfig.keyId}` : data?.inboundKeyId || '—'}
              </div>
            </div>
          </div>

          {/* MailHarbor Public Key & Asymmetric JWT Pairing Card */}
          {data?.jwtConfigError && (
            <ErrorBanner message={data.jwtConfigError} />
          )}
          {data?.jwtConfig && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">MailHarbor Asymmetric JWT Public Key</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Copy this PEM into MailHarbor&apos;s <span className="font-mono">PLATFORM_ADMIN_PUBLIC_KEY_PEM</span> environment variable. The private key stays strictly on the server.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleCopyPublicKey}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    {copiedKey ? 'Copied PEM' : 'Copy Public Key'}
                  </button>
                  {canManage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleTestJwtRoundtrip}
                      className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-60"
                    >
                      Test JWT Signature
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs border-y border-slate-100 py-3">
                <div>
                  <div className="text-slate-500">Algorithm</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5">{data.jwtConfig.algorithm}</div>
                </div>
                <div>
                  <div className="text-slate-500">Issuer (iss)</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5 truncate">{data.jwtConfig.issuer}</div>
                </div>
                <div>
                  <div className="text-slate-500">Audience (aud)</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5 truncate">{data.jwtConfig.audience}</div>
                </div>
                <div>
                  <div className="text-slate-500">Key source</div>
                  <div className="font-medium text-slate-900 mt-0.5">
                    {data.jwtConfig.ephemeral ? 'Ephemeral preview key' : 'Configured env key'}
                  </div>
                </div>
              </div>

              <pre className="rounded-lg bg-slate-900 p-3.5 font-mono text-[11px] text-slate-100 overflow-x-auto select-all">
                {data.jwtConfig.publicKeyPem}
              </pre>

              {jwtTestOutput && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3.5 text-xs font-mono text-emerald-950 overflow-x-auto">
                  <pre>{JSON.stringify(jwtTestOutput, null, 2)}</pre>
                </div>
              )}
            </div>
          )}

          {/* Sync Queue */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">Synchronisation Queue</h2>
              <p className="text-xs text-slate-500">Pending or failed outbound entitlement and tenant status updates</p>
            </div>
            {loading ? (
              <TableSkeleton rows={3} cols={5} />
            ) : !data?.syncQueue.length ? (
              <div className="px-5 py-8 text-center text-xs text-slate-500">
                Synchronisation queue is empty. Outbound updates queue automatically when the client API is unreachable.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Event / Tenant</th>
                      <th className="px-4 py-2.5 font-medium">Attempts</th>
                      <th className="px-4 py-2.5 font-medium">Last error</th>
                      <th className="px-4 py-2.5 font-medium">Status</th>
                      <th className="px-5 py-2.5 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.syncQueue.map((q) => (
                      <tr key={q.id}>
                        <td className="px-5 py-3">
                          <div className="font-medium text-slate-900">{q.eventType}</div>
                          <div className="font-mono text-[11px] text-slate-500">{q.tenantId || 'platform'}</div>
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                          {q.attemptCount}/{q.maxAttempts}
                        </td>
                        <td className="px-4 py-3 text-slate-500 max-w-xs truncate">{q.lastError || '—'}</td>
                        <td className="px-4 py-3"><StatusText status={q.status} /></td>
                        <td className="px-5 py-3 text-right">
                          {canManage && q.status !== 'succeeded' && (
                            <button
                              type="button"
                              onClick={() => handleRetry(q.id)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-900"
                            >
                              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                              Retry
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Credentials Metadata */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">Integration Credentials Metadata</h2>
              <p className="text-xs text-slate-500">Fingerprints only — signing secrets are loaded strictly from server environment variables</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Credential</th>
                    <th className="px-4 py-2.5 font-medium">Direction</th>
                    <th className="px-4 py-2.5 font-medium">Key ID / Fingerprint</th>
                    <th className="px-4 py-2.5 font-medium">Last used</th>
                    <th className="px-5 py-2.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(data?.credentials ?? []).map((c) => (
                    <tr key={c.id}>
                      <td className="px-5 py-3 font-medium text-slate-900">{c.name}</td>
                      <td className="px-4 py-3 text-slate-600 capitalize">{c.direction}</td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600">
                        <div>{c.keyId}</div>
                        <div className="text-slate-400">sha256:{c.secretFingerprint}…</div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-500">{formatDateTime(c.lastUsedAt)}</td>
                      <td className="px-5 py-3"><StatusText status={c.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* API Request Logs */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">API Request Logs</h2>
              <p className="text-xs text-slate-500">Latest inbound and outbound signed server-to-server requests</p>
            </div>
            {loading ? (
              <TableSkeleton rows={4} cols={5} />
            ) : !data?.logs.length ? (
              <div className="px-5 py-8 text-center text-xs text-slate-500">No integration API requests recorded yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Direction / Endpoint</th>
                      <th className="px-4 py-2.5 font-medium">HTTP</th>
                      <th className="px-4 py-2.5 font-medium text-right">Latency</th>
                      <th className="px-4 py-2.5 font-medium">Error</th>
                      <th className="px-5 py-2.5 font-medium text-right">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.logs.map((log) => (
                      <tr key={log.id} className="hover:bg-slate-50/70">
                        <td className="px-5 py-2.5 font-mono text-[11px] text-slate-900">
                          <span className="text-slate-500 mr-1.5 uppercase">{log.direction}</span>
                          <span className="font-semibold mr-1.5">{log.method}</span>
                          <span>{log.endpoint}</span>
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums">
                          <span className={log.statusCode >= 200 && log.statusCode < 300 ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
                            {log.statusCode || 'NET'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-right text-slate-600">{log.latencyMs}ms</td>
                        <td className="px-4 py-2.5 text-slate-500 max-w-xs truncate">{log.errorMessage || '—'}</td>
                        <td className="px-5 py-2.5 font-mono tabular-nums text-right text-slate-400">{formatDateTime(log.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'simulator' && (
        <div className="space-y-5">
          <form onSubmit={handleSimulateSignedCall} className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Live Signed Request Simulator</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Signs a real <span className="font-mono">POST /api/v1/platform/tenants</span> payload using server-side HMAC-SHA256, unique nonce, timestamp window, and idempotency key. Re-submitting the same idempotency key verifies duplicate tenant prevention.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Tenant ID (optional)</label>
                <input
                  value={simForm.tenantId}
                  onChange={(e) => setSimForm({ ...simForm, tenantId: e.target.value })}
                  placeholder="Auto-generated if empty"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Idempotency key (optional)</label>
                <input
                  value={simForm.idempotencyKey}
                  onChange={(e) => setSimForm({ ...simForm, idempotencyKey: e.target.value })}
                  placeholder="Reuse to test replay caching"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Organization name</label>
                <input
                  required
                  value={simForm.organizationName}
                  onChange={(e) => setSimForm({ ...simForm, organizationName: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Primary domain</label>
                <input
                  required
                  value={simForm.primaryDomain}
                  onChange={(e) => setSimForm({ ...simForm, primaryDomain: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Contact email</label>
                <input
                  required
                  type="email"
                  value={simForm.contactEmail}
                  onChange={(e) => setSimForm({ ...simForm, contactEmail: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            </div>
            {canManage ? (
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
              >
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                {busy ? 'Sending Signed Request…' : 'Send Signed Provisioning Request'}
              </button>
            ) : (
              <p className="text-xs text-slate-500">Requires integrations.manage permission.</p>
            )}
          </form>

          {simOutput && (
            <div className="rounded-xl border border-slate-200 bg-slate-900 p-5 text-xs font-mono text-slate-100 overflow-x-auto">
              <pre>{JSON.stringify(simOutput, null, 2)}</pre>
            </div>
          )}
        </div>
      )}

      {tab === 'docs' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">MailHarbor Asymmetric JWT Authentication Contract</h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              Outbound requests from Mailcore Control to MailHarbor (<span className="font-mono">/api/v1/platform/*</span>) use short-lived asymmetric signed JWTs (<span className="font-mono">EdDSA</span> / <span className="font-mono">RS256</span> / <span className="font-mono">ES256</span>) verified by MailHarbor against <span className="font-mono">PLATFORM_ADMIN_PUBLIC_KEY_PEM</span> with issuer, audience, clock-skew, replay (<span className="font-mono">jti</span>), and idempotency checks.
            </p>
            <div className="rounded-lg bg-slate-900 p-4 font-mono text-xs text-slate-100 overflow-x-auto">
              <pre>{`Authorization: Bearer <SIGNED_ASYMMETRIC_JWT>
X-Idempotency-Key: <UUID for POST / PUT / PATCH>
X-Platform-Key-Id: <PLATFORM_API_KEY_ID>

Signed JWT Claims:
  iss:       mailcore-super-admin
  aud:       mailharbor-platform-api
  iat / exp: 120s short-lived window
  jti:       unique UUID per request (replay protection)
  bodyHash:  SHA-256 hex digest of raw request body`}</pre>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">Versioned Platform API Contracts (/api/v1/platform)</h2>
            </div>
            <div className="divide-y divide-slate-100">
              {API_ENDPOINTS_DOC.map((ep) => (
                <div key={ep.path} className="p-5 space-y-2.5 text-xs">
                  <div className="font-mono font-semibold text-slate-900">
                    <span className="text-blue-700 mr-2">{ep.method}</span>
                    {ep.path}
                  </div>
                  <p className="text-slate-600">{ep.summary}</p>
                  {ep.request && (
                    <div>
                      <div className="text-[11px] font-medium text-slate-500 mb-1">Request JSON</div>
                      <pre className="rounded-lg bg-slate-50 border border-slate-200 p-3 font-mono text-[11px] text-slate-800 overflow-x-auto">{ep.request}</pre>
                    </div>
                  )}
                  <div>
                    <div className="text-[11px] font-medium text-slate-500 mb-1">Response JSON</div>
                    <pre className="rounded-lg bg-slate-50 border border-slate-200 p-3 font-mono text-[11px] text-slate-800 overflow-x-auto">{ep.response}</pre>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">Required Environment Variables to Connect Both Applications</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-y border-slate-200 text-slate-500">
                  <tr>
                    <th className="px-4 py-2 font-medium">Variable</th>
                    <th className="px-4 py-2 font-medium">Application</th>
                    <th className="px-4 py-2 font-medium">Purpose</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">PLATFORM_API_KEY_ID</td>
                    <td className="px-4 py-2.5 text-slate-600">Both apps</td>
                    <td className="px-4 py-2.5 text-slate-600">Identifies the inbound HMAC signing key sent by the client backend.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">PLATFORM_API_SIGNING_SECRET</td>
                    <td className="px-4 py-2.5 text-slate-600">Both apps</td>
                    <td className="px-4 py-2.5 text-slate-600">Shared high-entropy secret for HMAC-SHA256 request signing and verification.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">ENTITLEMENT_SIGNING_SECRET</td>
                    <td className="px-4 py-2.5 text-slate-600">Both apps</td>
                    <td className="px-4 py-2.5 text-slate-600">Signs licence and entitlement JSON payloads so the client independently verifies limits.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">CLIENT_API_BASE_URL</td>
                    <td className="px-4 py-2.5 text-slate-600">Super Admin</td>
                    <td className="px-4 py-2.5 text-slate-600">Origin URL of the separate customer webmail backend API.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">CLIENT_API_KEY_ID / CLIENT_API_SIGNING_SECRET</td>
                    <td className="px-4 py-2.5 text-slate-600">Super Admin & Client</td>
                    <td className="px-4 py-2.5 text-slate-600">Authenticates outbound status/subscription updates pushed to the client backend.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">ADMIN_BOOTSTRAP_PASSCODE / INITIAL_SUPER_ADMIN_EMAIL</td>
                    <td className="px-4 py-2.5 text-slate-600">Super Admin</td>
                    <td className="px-4 py-2.5 text-slate-600">Optional bootstrap gate for claiming the initial Super Administrator account.</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-slate-900">SQL_HOST / SQL_USER / SQL_PASSWORD / SQL_DB_NAME</td>
                    <td className="px-4 py-2.5 text-slate-600">Super Admin</td>
                    <td className="px-4 py-2.5 text-slate-600">Dedicated PostgreSQL database credentials (never shared with the client database).</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
