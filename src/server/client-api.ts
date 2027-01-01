import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { apiRequestLogs, entitlements, syncQueue, tenants } from '../db/schema.ts';
import { getSettingValue } from './audit.ts';
import { getActiveAsymmetricKeyPair, signAsymmetricJwt } from './asymmetric-jwt.ts';
import { sha256Hex, validateOutboundBaseUrl } from './crypto.ts';

export interface OutboundApiResult {
  ok: boolean;
  configured: boolean;
  queued: boolean;
  statusCode: number;
  latencyMs: number;
  authMode: 'asymmetric_jwt';
  algorithm: string;
  jti: string;
  data?: unknown;
  error?: string;
}

export function normalizeClientBaseUrl(raw: string): string {
  let trimmed = (raw || '').trim().replace(/^["']|["']$/g, '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname
      .replace(/\/api\/v1\/platform(\/.*)?$/i, '')
      .replace(/\/+$/, '');
    return `${parsed.origin}${cleanedPath}`;
  } catch {
    return trimmed
      .replace(/\/api\/v1\/platform(\/.*)?$/i, '')
      .replace(/\/+$/, '');
  }
}

export async function callClientPlatformApi(options: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: unknown;
  tenantId?: string;
  eventType?: string;
  enqueueOnFailure?: boolean;
  idempotencyKey?: string;
}): Promise<OutboundApiResult> {
  const rawBaseUrl = await getSettingValue<string>(
    'client_api_base_url',
    process.env['CLIENT_API_BASE_URL'] || '',
  );
  const baseUrl = normalizeClientBaseUrl(rawBaseUrl || '');
  const timeoutMs = await getSettingValue<number>('api_timeout_ms', 8000);
  const maxAttempts = await getSettingValue<number>('api_retry_max_attempts', 5);
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : '';
  const bodyHash = sha256Hex(rawBody);
  const idemKey = options.idempotencyKey || `idem_${crypto.randomUUID()}`;
  const initialPath = options.path.startsWith('/') ? options.path : `/${options.path}`;

  let kp: ReturnType<typeof getActiveAsymmetricKeyPair>;
  let signedJwt: ReturnType<typeof signAsymmetricJwt>;
  try {
    kp = getActiveAsymmetricKeyPair();
    // Sign every outbound MailHarbor request with an asymmetric JWT (EdDSA / RS256 / ES256)
    signedJwt = signAsymmetricJwt(
      {
        method: options.method,
        path: initialPath,
        bodyHash,
        tenantId: options.tenantId ?? undefined,
      },
      { ttlSeconds: 120 },
    );
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : 'Outbound JWT signing key is missing or invalid.';
    if (options.enqueueOnFailure && options.eventType) {
      await enqueueSyncEvent({
        eventType: options.eventType,
        tenantId: options.tenantId,
        payload: {
          method: options.method,
          path: initialPath,
          body: options.body ?? null,
          idempotencyKey: idemKey,
        },
        maxAttempts,
        lastError: errorMsg,
      });
    }
    return {
      ok: false,
      configured: Boolean(baseUrl),
      queued: Boolean(options.enqueueOnFailure && options.eventType),
      statusCode: 0,
      latencyMs: 0,
      authMode: 'asymmetric_jwt',
      algorithm: process.env['PLATFORM_JWT_ALGORITHM'] || 'EdDSA',
      jti: '',
      error: errorMsg,
    };
  }

  // If MailHarbor base URL is not yet configured, keep Super Admin fully operational and queue mutations
  if (!baseUrl) {
    const errorMsg = 'MailHarbor client API base URL is not configured.';
    if (options.enqueueOnFailure && options.eventType) {
      await enqueueSyncEvent({
        eventType: options.eventType,
        tenantId: options.tenantId,
        payload: {
          method: options.method,
          path: initialPath,
          body: options.body ?? null,
          idempotencyKey: idemKey,
        },
        maxAttempts,
        lastError: errorMsg,
      });
    }
    await db.insert(apiRequestLogs).values({
      direction: 'outbound',
      method: options.method,
      endpoint: initialPath,
      tenantId: options.tenantId ?? null,
      statusCode: 0,
      latencyMs: 0,
      idempotencyKey: idemKey,
      keyId: kp.keyId,
      errorMessage: errorMsg,
    });
    return {
      ok: false,
      configured: false,
      queued: Boolean(options.enqueueOnFailure && options.eventType),
      statusCode: 0,
      latencyMs: 0,
      authMode: 'asymmetric_jwt',
      algorithm: kp.algorithm,
      jti: signedJwt.payload.jti,
      error: errorMsg,
    };
  }

  const urlCheck = validateOutboundBaseUrl(baseUrl);
  if (!urlCheck.safe) {
    const errorMsg = `Blocked outbound URL: ${urlCheck.reason}`;
    await db.insert(apiRequestLogs).values({
      direction: 'outbound',
      method: options.method,
      endpoint: initialPath,
      tenantId: options.tenantId ?? null,
      statusCode: 0,
      latencyMs: 0,
      idempotencyKey: idemKey,
      keyId: kp.keyId,
      errorMessage: errorMsg,
    });
    return {
      ok: false,
      configured: true,
      queued: false,
      statusCode: 0,
      latencyMs: 0,
      authMode: 'asymmetric_jwt',
      algorithm: kp.algorithm,
      jti: signedJwt.payload.jti,
      error: errorMsg,
    };
  }

  let targetUrl = `${baseUrl}${initialPath}`;
  let currentPath = initialPath;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs, 1000), 30000));

  try {
    let res!: globalThis.Response;
    // Follow redirects manually so fetch() never downgrades POST/PUT/PATCH to GET on 301/302/303
    for (let hop = 0; hop <= 3; hop++) {
      res = await fetch(targetUrl, {
        method: options.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${signedJwt.token}`,
          'X-Platform-Key-Id': kp.keyId,
          'X-Platform-Algorithm': kp.algorithm,
          'X-Idempotency-Key': idemKey,
        },
        body: options.method === 'GET' ? undefined : rawBody,
        redirect: 'manual',
        signal: controller.signal,
      });

      const isRedirect = res.status >= 301 && res.status <= 308 && res.status !== 304;
      const location = res.headers.get('location');
      if (!isRedirect || !location || hop === 3) {
        break;
      }

      const nextUrl = new URL(location, targetUrl);
      const nextCheck = validateOutboundBaseUrl(nextUrl.origin);
      if (!nextCheck.safe) {
        throw new Error(`Blocked redirect target: ${nextCheck.reason}`);
      }
      targetUrl = nextUrl.toString();
      if (nextUrl.pathname !== currentPath) {
        currentPath = nextUrl.pathname;
        signedJwt = signAsymmetricJwt(
          {
            method: options.method,
            path: currentPath,
            bodyHash,
            tenantId: options.tenantId ?? undefined,
          },
          { ttlSeconds: 120 },
        );
      }
    }

    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }

    const upstreamError =
      parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>)['error'] === 'string'
        ? String((parsed as Record<string, unknown>)['error'])
        : null;

    await db.insert(apiRequestLogs).values({
      direction: 'outbound',
      method: options.method,
      endpoint: currentPath,
      tenantId: options.tenantId ?? null,
      statusCode: res.status,
      latencyMs,
      idempotencyKey: idemKey,
      keyId: kp.keyId,
      errorMessage: res.ok ? null : upstreamError ? `HTTP ${res.status}: ${upstreamError}` : `HTTP ${res.status}`,
    });

    if (!res.ok) {
      const errMsg = upstreamError
        ? `MailHarbor API returned HTTP ${res.status}: ${upstreamError}`
        : `MailHarbor API returned HTTP ${res.status}`;
      if (options.enqueueOnFailure && options.eventType) {
        await enqueueSyncEvent({
          eventType: options.eventType,
          tenantId: options.tenantId,
          payload: { method: options.method, path: initialPath, body: options.body ?? null, idempotencyKey: idemKey },
          maxAttempts,
          lastError: errMsg,
        });
      }
      return {
        ok: false,
        configured: true,
        queued: Boolean(options.enqueueOnFailure && options.eventType),
        statusCode: res.status,
        latencyMs,
        authMode: 'asymmetric_jwt',
        algorithm: kp.algorithm,
        jti: signedJwt.payload.jti,
        data: parsed,
        error: errMsg,
      };
    }

    if (options.tenantId) {
      await db
        .update(tenants)
        .set({ lastSyncedAt: new Date(), updatedAt: new Date() })
        .where(eq(tenants.tenantId, options.tenantId));
    }

    return {
      ok: true,
      configured: true,
      queued: false,
      statusCode: res.status,
      latencyMs,
      authMode: 'asymmetric_jwt',
      algorithm: kp.algorithm,
      jti: signedJwt.payload.jti,
      data: parsed,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const errorMsg = isAbort
      ? `MailHarbor API request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : 'MailHarbor API connection failed';

    await db.insert(apiRequestLogs).values({
      direction: 'outbound',
      method: options.method,
      endpoint: options.path,
      tenantId: options.tenantId ?? null,
      statusCode: 0,
      latencyMs,
      idempotencyKey: idemKey,
      keyId: kp.keyId,
      errorMessage: errorMsg,
    });

    if (options.enqueueOnFailure && options.eventType) {
      await enqueueSyncEvent({
        eventType: options.eventType,
        tenantId: options.tenantId,
        payload: { method: options.method, path: options.path, body: options.body ?? null, idempotencyKey: idemKey },
        maxAttempts,
        lastError: errorMsg,
      });
    }

    return {
      ok: false,
      configured: true,
      queued: Boolean(options.enqueueOnFailure && options.eventType),
      statusCode: 0,
      latencyMs,
      authMode: 'asymmetric_jwt',
      algorithm: kp.algorithm,
      jti: signedJwt.payload.jti,
      error: errorMsg,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function enqueueSyncEvent(params: {
  eventType: string;
  tenantId?: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  lastError?: string;
}) {
  const backoffMs = 30_000;
  const [row] = await db
    .insert(syncQueue)
    .values({
      eventType: params.eventType,
      tenantId: params.tenantId ?? null,
      payload: params.payload,
      status: 'pending',
      attemptCount: 0,
      maxAttempts: params.maxAttempts ?? 5,
      nextRetryAt: new Date(Date.now() + backoffMs),
      lastError: params.lastError ?? null,
    })
    .returning();
  return row;
}

export async function retrySyncQueueItem(queueId: number) {
  const [item] = await db.select().from(syncQueue).where(eq(syncQueue.id, queueId));
  if (!item) return { found: false as const };

  await db
    .update(syncQueue)
    .set({ status: 'processing', attemptCount: item.attemptCount + 1, updatedAt: new Date() })
    .where(eq(syncQueue.id, queueId));

  const payload = item.payload as {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
    path?: string;
    body?: unknown;
    idempotencyKey?: string;
    entitlementId?: number;
  };

  const retryPath = payload.path || '/api/v1/platform/health';
  const retryMethod = payload.method || (/\/health\/?$/.test(retryPath) ? 'GET' : 'POST');

  const result = await callClientPlatformApi({
    method: retryMethod,
    path: retryPath,
    body: retryMethod === 'GET' ? undefined : (payload.body ?? undefined),
    tenantId: item.tenantId ?? undefined,
    idempotencyKey: payload.idempotencyKey,
    enqueueOnFailure: false,
  });

  if (result.ok) {
    await db
      .update(syncQueue)
      .set({ status: 'succeeded', lastError: null, updatedAt: new Date() })
      .where(eq(syncQueue.id, queueId));
    if (payload.entitlementId) {
      await db
        .update(entitlements)
        .set({ syncedToClientAt: new Date() })
        .where(eq(entitlements.id, payload.entitlementId));
    }
  } else {
    const newAttempt = item.attemptCount + 1;
    const exhausted = newAttempt >= item.maxAttempts;
    const delayMs = Math.min(30_000 * Math.pow(2, newAttempt), 3_600_000);
    await db
      .update(syncQueue)
      .set({
        status: exhausted ? 'failed' : 'pending',
        lastError: result.error || 'Sync failed',
        nextRetryAt: new Date(Date.now() + delayMs),
        updatedAt: new Date(),
      })
      .where(eq(syncQueue.id, queueId));
  }

  const [updated] = await db.select().from(syncQueue).where(eq(syncQueue.id, queueId));
  return { found: true as const, item: updated, result };
}
