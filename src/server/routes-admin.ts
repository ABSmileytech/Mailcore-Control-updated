import { Router } from 'express';
import crypto from 'node:crypto';
import { desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { classifyDbError, db } from '../db/index.ts';
import {
  adminPermissions,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUsers,
  apiRequestLogs,
  auditLogs,
  entitlements,
  integrationCredentials,
  licences,
  passwordResetTokens,
  platformSettings,
  subscriptionPlans,
  syncQueue,
  tenantSubscriptions,
  tenants,
} from '../db/schema.ts';
import { getAllSettingsMap, getSettingValue, recordAuditLog } from './audit.ts';
import {
  requireAdminAuth,
  requirePermission,
  type AdminRequest,
} from './auth-middleware.ts';
import {
  callClientPlatformApi,
  callClientTenantApiWithAutoProvision,
  enqueueSyncEvent,
  extractRemoteEntitlementVersion,
  isLicenceKeyConflictResponse,
  isStaleEntitlementVersionResponse,
  isTenantNotFoundResponse,
  normalizeClientBaseUrl,
  provisionTenantOnClient,
  requestTenantPasswordResetOnClient,
  retrySyncQueueItem,
} from './client-api.ts';
import {
  generateLicenceKey,
  getPlatformKeyId,
  getPlatformSigningSecret,
  hashPassword,
  sha256Hex,
  signEntitlementPayload,
  signPlatformRequest,
  verifyEntitlementSignature,
} from './crypto.ts';
import {
  buildSignableEntitlementObject,
  getDefaultPlan,
  isPlaceholderLicenceKey,
  issueSignedEntitlement,
  makeUnassignedLicenceKey,
  provisionTenantIdempotent,
  signEntitlementAsymmetricToken,
} from './entitlements.ts';
import {
  getPublicJwtMetadata,
  signAsymmetricJwt,
  verifyAsymmetricJwt,
} from './asymmetric-jwt.ts';

export const adminRouter = Router();

function describeAdminError(error: unknown, fallback: string): string {
  const dbMsg = classifyDbError(error);
  if (dbMsg) return dbMsg;
  if (error instanceof Error) {
    const msg = error.message;
    if (
      msg.includes('PLATFORM_ADMIN_PRIVATE_KEY_PEM') ||
      msg.includes('ENTITLEMENT_SIGNING_SECRET') ||
      msg.includes('PLATFORM_API_SIGNING_SECRET') ||
      msg.includes('MFA_ENCRYPTION_KEY') ||
      msg.includes('No active subscription plan')
    ) {
      return msg;
    }
  }
  return fallback;
}

function buildSubscriptionPushBody(params: {
  tenantId: string;
  subscription?: typeof tenantSubscriptions.$inferSelect | null;
  licence?: typeof licences.$inferSelect | null;
  entitlement: typeof entitlements.$inferSelect;
  entitlementToken: string;
}) {
  const effectiveLicenceKey =
    params.licence?.licenceKey ??
    (isPlaceholderLicenceKey(params.entitlement.licenceKey) ? null : params.entitlement.licenceKey);
  return {
    tenantId: params.tenantId,
    planCode: params.entitlement.planCode,
    status: params.entitlement.status,
    licenceKey: effectiveLicenceKey,
    licence: params.licence ?? null,
    subscription: params.subscription ?? null,
    limits: {
      maxUsers: params.entitlement.maxUsers,
      maxPrimaryMailboxes: params.entitlement.maxPrimaryMailboxes,
      maxConnectedAccounts: params.entitlement.maxConnectedAccounts,
      maxTotalMailboxes: params.entitlement.maxTotalMailboxes,
      storageLimitMb: params.entitlement.storageLimitMb,
    },
    features: params.entitlement.features,
    entitlement: params.entitlement,
    entitlementToken: params.entitlementToken,
  };
}

async function pushTenantEntitlementToClient(params: {
  tenantId: string;
  subscription?: typeof tenantSubscriptions.$inferSelect | null;
  licence?: typeof licences.$inferSelect | null;
  entitlement: typeof entitlements.$inferSelect;
  eventType: string;
  enqueueOnFailure?: boolean;
}) {
  const shouldEnqueue = params.enqueueOnFailure ?? true;
  let activeEntitlement = params.entitlement;

  // Automatically migrate legacy shared literal "UNASSIGNED" rows to a tenant-unique key
  // so MailHarbor never rejects them with HTTP 409 "This licence key is already assigned to a different tenant."
  if (activeEntitlement.licenceKey.trim().toUpperCase() === 'UNASSIGNED') {
    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.code, activeEntitlement.planCode));
    if (plan) {
      activeEntitlement = await issueSignedEntitlement({
        tenantId: params.tenantId,
        licenceKey: makeUnassignedLicenceKey(params.tenantId),
        plan,
        status: activeEntitlement.status,
        expiresAt: activeEntitlement.expiresAt,
        minVersion: activeEntitlement.version + 1,
        overrides: {
          maxUsers: activeEntitlement.maxUsers,
          maxConnectedAccounts: activeEntitlement.maxConnectedAccounts,
          maxTotalMailboxes: activeEntitlement.maxTotalMailboxes,
          storageLimitMb: activeEntitlement.storageLimitMb,
        },
      });
    }
  }

  const signAndBuildBody = (ent: typeof entitlements.$inferSelect) => {
    const entitlementToken = signEntitlementAsymmetricToken(ent).token;
    return buildSubscriptionPushBody({
      tenantId: params.tenantId,
      subscription: params.subscription,
      licence: params.licence,
      entitlement: ent,
      entitlementToken,
    });
  };

  let body: ReturnType<typeof buildSubscriptionPushBody>;
  try {
    body = signAndBuildBody(activeEntitlement);
  } catch (err) {
    return {
      ok: false,
      configured: Boolean(process.env['CLIENT_API_BASE_URL']),
      queued: false,
      statusCode: 0,
      latencyMs: 0,
      authMode: 'asymmetric_jwt' as const,
      algorithm: process.env['PLATFORM_JWT_ALGORITHM'] || 'EdDSA',
      jti: '',
      error: err instanceof Error ? err.message : 'Unable to sign entitlement JWT token.',
    };
  }

  const subPath = `/api/v1/platform/tenants/${encodeURIComponent(params.tenantId)}/subscription`;
  let clientSync = await callClientTenantApiWithAutoProvision({
    method: 'PUT',
    path: subPath,
    tenantId: params.tenantId,
    planCode: activeEntitlement.planCode,
    eventType: params.eventType,
    enqueueOnFailure: false,
    body,
  });

  // Auto-recover from HTTP 409 "Stale entitlement version ignored." by synchronizing past MailHarbor's stored version
  if (!clientSync.ok && isStaleEntitlementVersionResponse(clientSync)) {
    let remoteVersion = extractRemoteEntitlementVersion(clientSync.data);
    if (remoteVersion === null) {
      const profileRes = await callClientPlatformApi({
        method: 'GET',
        path: `/api/v1/platform/tenants/${encodeURIComponent(params.tenantId)}`,
        tenantId: params.tenantId,
      });
      if (profileRes.ok) {
        remoteVersion = extractRemoteEntitlementVersion(profileRes.data);
      }
    }

    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.code, activeEntitlement.planCode));

    if (plan) {
      const bumpAttempts = remoteVersion !== null ? 1 : 2;
      for (let attempt = 0; attempt < bumpAttempts; attempt++) {
        const minVersion = Math.max(activeEntitlement.version, remoteVersion ?? activeEntitlement.version) + 1;
        activeEntitlement = await issueSignedEntitlement({
          tenantId: params.tenantId,
          licenceKey: activeEntitlement.licenceKey,
          plan,
          status: activeEntitlement.status,
          expiresAt: activeEntitlement.expiresAt,
          minVersion,
          overrides: {
            maxUsers: activeEntitlement.maxUsers,
            maxConnectedAccounts: activeEntitlement.maxConnectedAccounts,
            maxTotalMailboxes: activeEntitlement.maxTotalMailboxes,
            storageLimitMb: activeEntitlement.storageLimitMb,
          },
        });

        try {
          body = signAndBuildBody(activeEntitlement);
        } catch (err) {
          return {
            ...clientSync,
            error: err instanceof Error ? err.message : 'Unable to re-sign entitlement JWT token.',
          };
        }

        clientSync = await callClientTenantApiWithAutoProvision({
          method: 'PUT',
          path: subPath,
          tenantId: params.tenantId,
          planCode: activeEntitlement.planCode,
          eventType: params.eventType,
          enqueueOnFailure: false,
          body,
        });

        if (clientSync.ok || !isStaleEntitlementVersionResponse(clientSync)) {
          break;
        }
        remoteVersion = extractRemoteEntitlementVersion(clientSync.data) ?? remoteVersion;
      }
    }
  }

  // Auto-recover from HTTP 409 "This licence key is already assigned to a different tenant."
  // when there is no real active licence or the entitlement carried a placeholder key
  if (
    !clientSync.ok &&
    isLicenceKeyConflictResponse(clientSync) &&
    (!params.licence || isPlaceholderLicenceKey(activeEntitlement.licenceKey))
  ) {
    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.code, activeEntitlement.planCode));
    if (plan) {
      activeEntitlement = await issueSignedEntitlement({
        tenantId: params.tenantId,
        licenceKey: makeUnassignedLicenceKey(params.tenantId),
        plan,
        status: activeEntitlement.status,
        expiresAt: activeEntitlement.expiresAt,
        minVersion: activeEntitlement.version + 1,
        overrides: {
          maxUsers: activeEntitlement.maxUsers,
          maxConnectedAccounts: activeEntitlement.maxConnectedAccounts,
          maxTotalMailboxes: activeEntitlement.maxTotalMailboxes,
          storageLimitMb: activeEntitlement.storageLimitMb,
        },
      });
      try {
        body = signAndBuildBody(activeEntitlement);
        clientSync = await callClientTenantApiWithAutoProvision({
          method: 'PUT',
          path: subPath,
          tenantId: params.tenantId,
          planCode: activeEntitlement.planCode,
          eventType: params.eventType,
          enqueueOnFailure: false,
          body,
        });
      } catch (err) {
        return {
          ...clientSync,
          error: err instanceof Error ? err.message : 'Unable to re-sign entitlement JWT token.',
        };
      }
    }
  }

  if (clientSync.ok) {
    await db
      .update(entitlements)
      .set({ syncedToClientAt: new Date() })
      .where(eq(entitlements.id, activeEntitlement.id));
  } else if (shouldEnqueue && params.eventType) {
    const maxAttempts = await getSettingValue<number>('api_retry_max_attempts', 5);
    await enqueueSyncEvent({
      eventType: params.eventType,
      tenantId: params.tenantId,
      payload: {
        method: 'PUT',
        path: subPath,
        body,
        idempotencyKey: `idem_${crypto.randomUUID()}`,
        entitlementId: activeEntitlement.id,
      },
      maxAttempts,
      lastError: clientSync.error || 'Sync failed',
    });
    clientSync = { ...clientSync, queued: true };
  }

  return clientSync;
}

async function revertTenantToFreePlan(params: {
  tenantId: string;
  eventType: string;
  enqueueOnFailure?: boolean;
}) {
  const freePlan = await getDefaultPlan();
  const now = new Date();

  const [subscription] = await db
    .insert(tenantSubscriptions)
    .values({
      tenantId: params.tenantId,
      planId: freePlan.id,
      status: 'active',
      startsAt: now,
      endsAt: null,
      customMaxUsers: null,
      customMaxConnectedAccounts: null,
      customMaxTotalMailboxes: null,
      customStorageLimitMb: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: tenantSubscriptions.tenantId,
      set: {
        planId: freePlan.id,
        status: 'active',
        endsAt: null,
        customMaxUsers: null,
        customMaxConnectedAccounts: null,
        customMaxTotalMailboxes: null,
        customStorageLimitMb: null,
        updatedAt: now,
      },
    })
    .returning();

  const freeEntitlement = await issueSignedEntitlement({
    tenantId: params.tenantId,
    licenceKey: makeUnassignedLicenceKey(params.tenantId),
    plan: freePlan,
    status: 'active',
    expiresAt: null,
  });

  const clientSync = await pushTenantEntitlementToClient({
    tenantId: params.tenantId,
    subscription,
    licence: null,
    entitlement: freeEntitlement,
    eventType: params.eventType,
    enqueueOnFailure: params.enqueueOnFailure ?? true,
  });

  return { freePlan, subscription, entitlement: freeEntitlement, clientSync };
}

async function setPlatformSettingUpsert(key: string, value: unknown, description: string, adminId?: number) {
  await db
    .insert(platformSettings)
    .values({
      key,
      value,
      description,
      updatedByAdminId: adminId ?? null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: {
        value,
        updatedByAdminId: adminId ?? null,
        updatedAt: new Date(),
      },
    });
}

// Every administrative endpoint requires verified session/token auth
adminRouter.use(requireAdminAuth);

// 1. Dashboard Overview
adminRouter.get('/dashboard', requirePermission('dashboard.read'), async (_req: AdminRequest, res) => {
  try {
    const allTenants = await db.select().from(tenants).orderBy(desc(tenants.registeredAt));
    const allPlans = await db.select().from(subscriptionPlans);
    const allSubs = await db.select().from(tenantSubscriptions);
    const allLicences = await db.select().from(licences);
    const recentAudits = await db
      .select()
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt))
      .limit(10);
    const recentLogs = await db
      .select()
      .from(apiRequestLogs)
      .orderBy(desc(apiRequestLogs.createdAt))
      .limit(50);
    const queueItems = await db.select().from(syncQueue);
    const clientBaseUrl = await getSettingValue<string>(
      'client_api_base_url',
      process.env['CLIENT_API_BASE_URL'] || '',
    );

    const planMap = new Map(allPlans.map((p) => [p.id, p]));

    const totalTenants = allTenants.length;
    const activeTenants = allTenants.filter((t) => t.status === 'active').length;
    const suspendedTenants = allTenants.filter((t) => t.status === 'suspended').length;
    const gracePeriodTenants = allTenants.filter((t) => t.status === 'grace_period').length;
    const totalUsers = allTenants.reduce((acc, t) => acc + t.userCount, 0);
    const totalPrimaryMailboxes = allTenants.reduce((acc, t) => acc + t.primaryMailboxCount, 0);
    const totalConnectedMailboxes = allTenants.reduce((acc, t) => acc + t.connectedMailboxCount, 0);
    const totalMailboxes = totalPrimaryMailboxes + totalConnectedMailboxes;

    const activeSubscriptions = allSubs.filter((s) => s.status === 'active').length;
    const freeTierSubscriptions = allSubs.filter((s) => {
      const plan = planMap.get(s.planId);
      return plan && plan.code === 'free' && s.status === 'active';
    }).length;
    const activeLicences = allLicences.filter((l) => l.status === 'active').length;

    const failedApiRequests = recentLogs.filter((l) => l.statusCode === 0 || l.statusCode >= 400).length;
    const lastSuccessfulSync = recentLogs.find((l) => l.statusCode >= 200 && l.statusCode < 300)?.createdAt ?? null;
    const pendingQueueCount = queueItems.filter((q) => q.status === 'pending' || q.status === 'processing').length;
    const failedQueueCount = queueItems.filter((q) => q.status === 'failed').length;

    // Build 14-day tenant registration chart series
    const today = new Date();
    const dailyMap = new Map<string, { date: string; registered: number; mailboxes: number }>();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      dailyMap.set(key, { date: key.slice(5), registered: 0, mailboxes: 0 });
    }
    for (const t of allTenants) {
      const key = new Date(t.registeredAt).toISOString().slice(0, 10);
      const entry = dailyMap.get(key);
      if (entry) {
        entry.registered += 1;
        entry.mailboxes += t.primaryMailboxCount + t.connectedMailboxCount;
      }
    }

    // Build tenant source breakdown
    const localSourceCount = allTenants.filter((t) => t.source === 'admin_console').length;
    const clientApiSourceCount = allTenants.filter((t) => t.source === 'client_api').length;

    res.json({
      summary: {
        totalTenants,
        activeTenants,
        suspendedTenants,
        gracePeriodTenants,
        totalUsers,
        totalPrimaryMailboxes,
        totalConnectedMailboxes,
        totalMailboxes,
        activeSubscriptions,
        freeTierSubscriptions,
        activeLicences,
        localSourceCount,
        clientApiSourceCount,
      },
      integrationHealth: {
        clientApiConfigured: Boolean(clientBaseUrl && clientBaseUrl.trim().length > 0),
        clientApiBaseUrl: clientBaseUrl || null,
        lastSuccessfulSync,
        failedApiRequests,
        pendingQueueCount,
        failedQueueCount,
        totalLoggedRequests: recentLogs.length,
      },
      charts: {
        registrationsByDay: Array.from(dailyMap.values()),
        statusBreakdown: [
          { name: 'Active', value: activeTenants, color: '#16a34a' },
          { name: 'Suspended', value: suspendedTenants, color: '#dc2626' },
          { name: 'Grace period', value: gracePeriodTenants, color: '#d97706' },
        ],
        mailboxBreakdown: [
          { name: 'Primary mailboxes', value: totalPrimaryMailboxes },
          { name: 'Connected accounts', value: totalConnectedMailboxes },
        ],
      },
      recentTenants: allTenants.slice(0, 6).map((t) => {
        const sub = allSubs.find((s) => s.tenantId === t.tenantId);
        const plan = sub ? planMap.get(sub.planId) : undefined;
        return {
          ...t,
          planName: plan?.name || 'Unassigned',
          planCode: plan?.code || 'none',
        };
      }),
      recentActivities: recentAudits,
    });
  } catch (error) {
    console.error('Dashboard load failed:', error);
    res.status(500).json({ error: 'Unable to load dashboard data.' });
  }
});

// 2. Tenant Management
adminRouter.get('/tenants', requirePermission('tenants.read'), async (req: AdminRequest, res) => {
  try {
    const search = String(req.query['search'] || '').trim().toLowerCase();
    const statusFilter = String(req.query['status'] || 'all').trim();

    const rows = await db.select().from(tenants).orderBy(desc(tenants.registeredAt));
    const subs = await db.select().from(tenantSubscriptions);
    const plans = await db.select().from(subscriptionPlans);
    const allLicences = await db.select().from(licences);

    const planMap = new Map(plans.map((p) => [p.id, p]));
    const subMap = new Map(subs.map((s) => [s.tenantId, s]));
    const licenceMap = new Map<string, typeof allLicences[number]>();
    const activeLicenceMap = new Map<string, typeof allLicences[number]>();
    for (const l of allLicences) {
      const existing = licenceMap.get(l.tenantId);
      if (!existing || l.issuedAt > existing.issuedAt) licenceMap.set(l.tenantId, l);
      if (l.status === 'active') {
        const existingActive = activeLicenceMap.get(l.tenantId);
        if (!existingActive || l.issuedAt > existingActive.issuedAt) activeLicenceMap.set(l.tenantId, l);
      }
    }

    const enriched = rows
      .map((t) => {
        const sub = subMap.get(t.tenantId);
        const plan = sub ? planMap.get(sub.planId) : undefined;
        const activeLicence = activeLicenceMap.get(t.tenantId);
        const latestLicence = licenceMap.get(t.tenantId);
        return {
          ...t,
          subscriptionStatus: sub?.status ?? 'none',
          planId: plan?.id ?? null,
          planCode: plan?.code ?? 'none',
          planName: plan?.name ?? 'Unassigned',
          maxUsers: sub?.customMaxUsers ?? plan?.maxUsers ?? 0,
          maxConnectedAccounts: sub?.customMaxConnectedAccounts ?? plan?.maxConnectedAccounts ?? 0,
          maxTotalMailboxes: sub?.customMaxTotalMailboxes ?? plan?.maxTotalMailboxes ?? 0,
          storageLimitMb: sub?.customStorageLimitMb ?? plan?.storageLimitMb ?? 0,
          licenceKey: activeLicence?.licenceKey ?? null,
          licenceStatus: activeLicence?.status ?? latestLicence?.status ?? null,
        };
      })
      .filter((t) => {
        if (statusFilter !== 'all' && t.status !== statusFilter) return false;
        if (!search) return true;
        return (
          t.tenantId.toLowerCase().includes(search) ||
          t.organizationName.toLowerCase().includes(search) ||
          t.primaryDomain.toLowerCase().includes(search) ||
          t.contactEmail.toLowerCase().includes(search)
        );
      });

    res.json({ tenants: enriched });
  } catch (error) {
    console.error('List tenants failed:', error);
    res.status(500).json({ error: 'Unable to load tenant registry.' });
  }
});

const createTenantSchema = z.object({
  tenantId: z.string().min(3).max(120).regex(/^[a-zA-Z0-9._-]+$/, 'Tenant ID may only contain letters, numbers, dots, underscores, or hyphens').optional(),
  organizationName: z.string().min(2).max(160),
  primaryDomain: z.string().min(3).max(160),
  contactEmail: z.string().email().max(200),
  planCode: z.string().max(64).optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128).optional(),
  sendPasswordResetLink: z.boolean().optional(),
});

function extractResetUrlFromPayload(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  for (const key of ['resetUrl', 'resetLink', 'setupUrl', 'passwordResetUrl', 'url']) {
    if (typeof obj[key] === 'string' && obj[key].trim().length > 0) return obj[key].trim();
  }
  return null;
}

adminRouter.post('/tenants', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const parsed = createTenantSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tenant details.' });
      return;
    }

    const generatedId = `tnt_${crypto.randomUUID().slice(0, 12)}`;
    const tenantId = parsed.data.tenantId?.trim() || generatedId;

    const existing = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (existing.length > 0) {
      res.status(409).json({ error: `Duplicate tenant ID "${tenantId}" is not permitted.` });
      return;
    }

    const result = await provisionTenantIdempotent({
      tenantId,
      organizationName: parsed.data.organizationName.trim(),
      primaryDomain: parsed.data.primaryDomain.trim().toLowerCase(),
      contactEmail: parsed.data.contactEmail.trim().toLowerCase(),
      planCode: parsed.data.planCode,
      source: 'admin_console',
    });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.created',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        organizationName: result.tenant.organizationName,
        planCode: result.entitlement?.planCode,
        passwordProvided: Boolean(parsed.data.password),
        sendPasswordResetLink: Boolean(parsed.data.sendPasswordResetLink),
      },
    });

    // Provision the tenant on MailHarbor first via POST /api/v1/platform/tenants before pushing subscription/limits.
    // Note: initialPassword is forwarded solely over the signed outbound call and is never persisted locally.
    const provisionResult = await provisionTenantOnClient(tenantId, {
      planCode: result.entitlement?.planCode,
      enqueueOnFailure: false,
      initialPassword: parsed.data.password,
      sendPasswordResetLink: parsed.data.sendPasswordResetLink,
    });

    let passwordReset: { ok: boolean; resetUrl?: string | null; error?: string; sent?: boolean } | null = null;
    if (parsed.data.sendPasswordResetLink && provisionResult.ok) {
      const inlineResetUrl = extractResetUrlFromPayload(provisionResult.data);
      const inlineData =
        provisionResult.data && typeof provisionResult.data === 'object'
          ? (provisionResult.data as Record<string, unknown>)
          : null;
      if (inlineResetUrl || inlineData?.['passwordResetSent'] === true) {
        passwordReset = { ok: true, resetUrl: inlineResetUrl, sent: true };
      } else {
        const resetRes = await requestTenantPasswordResetOnClient(tenantId, result.tenant.contactEmail);
        passwordReset = {
          ok: resetRes.ok,
          resetUrl: extractResetUrlFromPayload(resetRes.data),
          sent: resetRes.ok,
          error: resetRes.ok ? undefined : resetRes.error,
        };
      }
    }

    let syncResult;
    if (provisionResult.ok) {
      syncResult = result.entitlement
        ? await pushTenantEntitlementToClient({
            tenantId,
            subscription: result.subscription,
            licence: result.licence,
            entitlement: result.entitlement,
            eventType: 'entitlement.issued',
            enqueueOnFailure: true,
          })
        : await callClientTenantApiWithAutoProvision({
            method: 'PUT',
            path: `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}/subscription`,
            tenantId,
            eventType: 'entitlement.issued',
            enqueueOnFailure: true,
            body: {
              tenantId,
              subscription: result.subscription,
              licence: result.licence,
              licenceKey: result.licence?.licenceKey ?? null,
              entitlement: null,
            },
          });
      if (syncResult.ok) {
        syncResult = { ...syncResult, autoProvisioned: true };
      }
    } else {
      const maxAttempts = await getSettingValue<number>('api_retry_max_attempts', 5);
      const subPath = `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}/subscription`;
      let queuedBody: Record<string, unknown> = {
        tenantId,
        subscription: result.subscription,
        licence: result.licence,
        licenceKey: result.licence?.licenceKey ?? null,
        entitlement: result.entitlement ?? null,
      };
      if (result.entitlement) {
        try {
          const entitlementToken = signEntitlementAsymmetricToken(result.entitlement).token;
          queuedBody = buildSubscriptionPushBody({
            tenantId,
            subscription: result.subscription,
            licence: result.licence,
            entitlement: result.entitlement,
            entitlementToken,
          });
        } catch {
          // keep unsigned body if signing key is missing; retry will re-attempt
        }
      }
      await enqueueSyncEvent({
        eventType: 'entitlement.issued',
        tenantId,
        payload: {
          method: 'PUT',
          path: subPath,
          body: queuedBody,
          idempotencyKey: `idem_${crypto.randomUUID()}`,
        },
        maxAttempts,
        lastError: provisionResult.error || 'Initial MailHarbor tenant provisioning failed',
      });
      syncResult = {
        ...provisionResult,
        queued: true,
        provisionAttempted: true,
        autoProvisioned: false,
      };
    }

    res.status(201).json({ ...result, clientSync: syncResult, passwordReset });
  } catch (error) {
    console.error('Admin tenant create failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to provision tenant.') });
  }
});

interface RemoteMailharborTenantInput {
  tenantId: string;
  organizationName: string;
  primaryDomain: string;
  contactEmail: string;
  status: 'active' | 'suspended' | 'grace_period';
  planCode?: string;
  userCount?: number;
  primaryMailboxCount?: number;
  connectedMailboxCount?: number;
  storageUsedMb?: number;
  remoteEntitlementVersion?: number | null;
}

function normalizeRemoteTenantRecord(
  raw: Record<string, unknown>,
  fallbackTenantId?: string,
  fallbacks?: {
    organizationName?: string;
    primaryDomain?: string;
    contactEmail?: string;
    planCode?: string;
  },
): RemoteMailharborTenantInput | null {
  const nestedTenant =
    raw['tenant'] && typeof raw['tenant'] === 'object' ? (raw['tenant'] as Record<string, unknown>) : raw;
  const nestedUsage =
    raw['usage'] && typeof raw['usage'] === 'object' ? (raw['usage'] as Record<string, unknown>) : nestedTenant;
  const nestedSub =
    raw['subscription'] && typeof raw['subscription'] === 'object'
      ? (raw['subscription'] as Record<string, unknown>)
      : null;

  const pickStr = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
    return '';
  };

  const pickNum = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.floor(v));
    }
    return undefined;
  };

  const tenantId = pickStr(
    nestedTenant['tenantId'],
    nestedTenant['externalTenantId'],
    nestedTenant['id'],
    raw['tenantId'],
    raw['id'],
    fallbackTenantId,
  );
  if (!tenantId || !/^[a-zA-Z0-9._-]+$/.test(tenantId)) return null;

  const domain =
    pickStr(
      nestedTenant['primaryDomain'],
      nestedTenant['domain'],
      raw['primaryDomain'],
      raw['domain'],
      fallbacks?.primaryDomain,
    ).toLowerCase() || 'mailharbor.local';

  const organizationName =
    pickStr(
      nestedTenant['organizationName'],
      nestedTenant['orgName'],
      nestedTenant['displayName'],
      nestedTenant['name'],
      raw['organizationName'],
      raw['name'],
      fallbacks?.organizationName,
    ).slice(0, 160) || `MailHarbor Tenant (${tenantId.slice(0, 8)})`;

  const rawEmail = pickStr(
    nestedTenant['contactEmail'],
    nestedTenant['ownerEmail'],
    nestedTenant['adminEmail'],
    nestedTenant['email'],
    raw['contactEmail'],
    raw['email'],
    fallbacks?.contactEmail,
  ).toLowerCase();
  const contactEmail = rawEmail.includes('@') ? rawEmail.slice(0, 200) : `admin@${domain}`;

  const rawStatus = pickStr(nestedTenant['status'], raw['status']).toLowerCase();
  const status: 'active' | 'suspended' | 'grace_period' =
    rawStatus === 'suspended' ? 'suspended' : rawStatus === 'grace_period' ? 'grace_period' : 'active';

  const planCode =
    pickStr(
      nestedTenant['planCode'],
      nestedSub?.['planCode'],
      raw['planCode'],
      fallbacks?.planCode,
    ) || undefined;

  return {
    tenantId,
    organizationName,
    primaryDomain: domain.slice(0, 160),
    contactEmail,
    status,
    planCode,
    userCount: pickNum(nestedUsage['userCount'], nestedTenant['userCount']),
    primaryMailboxCount: pickNum(nestedUsage['primaryMailboxCount'], nestedTenant['primaryMailboxCount']),
    connectedMailboxCount: pickNum(nestedUsage['connectedMailboxCount'], nestedTenant['connectedMailboxCount']),
    storageUsedMb: pickNum(nestedUsage['storageUsedMb'], nestedTenant['storageUsedMb']),
    remoteEntitlementVersion: extractRemoteEntitlementVersion(raw),
  };
}

async function upsertAndLinkMailharborTenant(remote: RemoteMailharborTenantInput) {
  const provisioned = await provisionTenantIdempotent({
    tenantId: remote.tenantId,
    organizationName: remote.organizationName,
    primaryDomain: remote.primaryDomain,
    contactEmail: remote.contactEmail,
    planCode: remote.planCode,
    userCount: remote.userCount,
    primaryMailboxCount: remote.primaryMailboxCount,
    connectedMailboxCount: remote.connectedMailboxCount,
    storageUsedMb: remote.storageUsedMb,
    source: 'client_api',
  });

  if (!provisioned.created) {
    const updates: Record<string, unknown> = {
      organizationName: remote.organizationName,
      primaryDomain: remote.primaryDomain,
      contactEmail: remote.contactEmail,
      status: remote.status,
      source: 'client_api',
      lastSyncedAt: new Date(),
      updatedAt: new Date(),
    };
    if (remote.userCount !== undefined) updates['userCount'] = remote.userCount;
    if (remote.primaryMailboxCount !== undefined) updates['primaryMailboxCount'] = remote.primaryMailboxCount;
    if (remote.connectedMailboxCount !== undefined) updates['connectedMailboxCount'] = remote.connectedMailboxCount;
    if (remote.storageUsedMb !== undefined) updates['storageUsedMb'] = remote.storageUsedMb;
    await db.update(tenants).set(updates).where(eq(tenants.tenantId, remote.tenantId));
  }

  let subscription = provisioned.subscription;
  let licence = provisioned.licence;
  let entitlement = provisioned.entitlement;

  let plan = subscription
    ? (await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, subscription.planId)))[0]
    : undefined;
  if (!plan && remote.planCode) {
    [plan] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.code, remote.planCode));
  }
  if (!plan) {
    [plan] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.code, 'free'));
  }

  if (!subscription && plan) {
    [subscription] = await db
      .insert(tenantSubscriptions)
      .values({
        tenantId: remote.tenantId,
        planId: plan.id,
        status: remote.status,
        startsAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
  }

  if (!licence && plan) {
    const now = new Date();
    const licenceKey = generateLicenceKey();
    [licence] = await db
      .insert(licences)
      .values({
        licenceKey,
        tenantId: remote.tenantId,
        planId: plan.id,
        status: 'active',
        issuedAt: now,
        expiresAt: null,
        signature: signEntitlementPayload({
          licenceKey,
          tenantId: remote.tenantId,
          planCode: plan.code,
          status: 'active',
          issuedAt: now.toISOString(),
          expiresAt: null,
        }),
        notes: 'Assigned during MailHarbor tenant sync & linking.',
      })
      .returning();
  }

  if (!entitlement && plan) {
    entitlement = await issueSignedEntitlement({
      tenantId: remote.tenantId,
      licenceKey: licence?.licenceKey || makeUnassignedLicenceKey(remote.tenantId),
      plan,
      status: subscription?.status || remote.status,
      expiresAt: licence?.expiresAt ?? subscription?.endsAt ?? null,
      minVersion:
        typeof remote.remoteEntitlementVersion === 'number' ? remote.remoteEntitlementVersion + 1 : undefined,
    });
  } else if (
    entitlement &&
    plan &&
    typeof remote.remoteEntitlementVersion === 'number' &&
    entitlement.version <= remote.remoteEntitlementVersion
  ) {
    const safeKey =
      licence?.licenceKey ||
      (isPlaceholderLicenceKey(entitlement.licenceKey)
        ? makeUnassignedLicenceKey(remote.tenantId)
        : entitlement.licenceKey);
    entitlement = await issueSignedEntitlement({
      tenantId: remote.tenantId,
      licenceKey: safeKey,
      plan,
      status: subscription?.status || remote.status,
      expiresAt: licence?.expiresAt ?? subscription?.endsAt ?? null,
      minVersion: remote.remoteEntitlementVersion + 1,
    });
  }

  const clientSync = entitlement
    ? await pushTenantEntitlementToClient({
        tenantId: remote.tenantId,
        subscription: subscription ?? null,
        licence: licence ?? null,
        entitlement,
        eventType: 'tenant.linked',
        enqueueOnFailure: true,
      })
    : null;

  const [refreshedTenant] = await db.select().from(tenants).where(eq(tenants.tenantId, remote.tenantId));

  return {
    created: provisioned.created,
    tenant: refreshedTenant ?? provisioned.tenant,
    subscription: subscription ?? null,
    licence: licence ?? null,
    entitlement: entitlement ?? null,
    clientSync,
  };
}

// Clear all local tenant registry rows in Mailcore Control (never deletes MailHarbor email data)
adminRouter.post('/tenants/clear', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const existing = await db.select({ tenantId: tenants.tenantId }).from(tenants);
    const deletedQueue = await db
      .delete(syncQueue)
      .where(isNotNull(syncQueue.tenantId))
      .returning({ id: syncQueue.id });
    await db.delete(entitlements);
    await db.delete(licences);
    await db.delete(tenantSubscriptions);
    await db.delete(tenants);

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenants.cleared',
      targetType: 'tenant_registry',
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { deletedCount: existing.length, clearedSyncQueue: deletedQueue.length },
    });

    res.json({ deletedCount: existing.length, clearedSyncQueue: deletedQueue.length });
  } catch (error) {
    console.error('Clear tenants failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to clear local tenant registry.') });
  }
});

// Pull all tenants directly from MailHarbor (GET /api/v1/platform/tenants, supporting pagination) and link/assign licences back
adminRouter.post('/tenants/sync-from-mailharbor', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const currentClientBaseUrl = normalizeClientBaseUrl(
      await getSettingValue<string>('client_api_base_url', process.env['CLIENT_API_BASE_URL'] || ''),
    );
    const cachedUnsupportedUrl = await getSettingValue<string>('mailharbor_list_tenants_unsupported_url', '');
    const forceDiscover = req.query['forceDiscover'] === 'true' || req.body?.forceDiscover === true;

    const rawList: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let firstError: { statusCode: number; error?: string } | null = null;
    let listSupported = !(
      !forceDiscover &&
      currentClientBaseUrl &&
      cachedUnsupportedUrl &&
      cachedUnsupportedUrl === currentClientBaseUrl
    );

    if (!listSupported) {
      firstError = { statusCode: 405, error: 'GET /api/v1/platform/tenants is not enabled on MailHarbor.' };
    } else {
      for (let page = 0; page < 10; page++) {
        const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        const listRes = await callClientPlatformApi({
          method: 'GET',
          path: `/api/v1/platform/tenants${qs}`,
          suppressLogOnStatuses: page === 0 ? [404, 405] : undefined,
        });

        if (!listRes.ok) {
          if (page === 0) {
            listSupported = listRes.statusCode !== 404 && listRes.statusCode !== 405;
            firstError = { statusCode: listRes.statusCode, error: listRes.error };
            if (!listSupported && currentClientBaseUrl) {
              await setPlatformSettingUpsert(
                'mailharbor_list_tenants_unsupported_url',
                currentClientBaseUrl,
                'Caches MailHarbor URLs that do not expose GET /api/v1/platform/tenants to avoid repeated 405 probes.',
                req.admin!.id,
              );
            }
          }
          break;
        }

        const payload = listRes.data;
        let pageItems: unknown[] = [];
        let nextCursor: string | null = null;

        if (Array.isArray(payload)) {
          pageItems = payload;
        } else if (payload && typeof payload === 'object') {
          const obj = payload as Record<string, unknown>;
          if (Array.isArray(obj['tenants'])) pageItems = obj['tenants'];
          else if (Array.isArray(obj['items'])) pageItems = obj['items'];
          else if (Array.isArray(obj['data'])) pageItems = obj['data'];

          if (typeof obj['nextCursor'] === 'string' && obj['nextCursor'].trim()) {
            nextCursor = obj['nextCursor'].trim();
          } else if (typeof obj['cursor'] === 'string' && obj['cursor'].trim() && obj['hasMore'] === true) {
            nextCursor = obj['cursor'].trim();
          }
        }

        rawList.push(...pageItems);
        if (!nextCursor || seenCursors.has(nextCursor) || pageItems.length === 0) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    // Deduplicate remote tenant records by canonical tenantId
    const byTenantId = new Map<string, RemoteMailharborTenantInput>();
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const normalized = normalizeRemoteTenantRecord(entry as Record<string, unknown>);
      if (!normalized) continue;
      byTenantId.set(normalized.tenantId, normalized);
    }

    let fallbackSynced = 0;
    let fallbackFailed = 0;

    if (!listSupported && firstError) {
      // MailHarbor doesn't expose GET /api/v1/platform/tenants yet — still sync every locally registered tenant in one click
      const existingTenants = await db.select().from(tenants);
      for (const localTenant of existingTenants) {
        const profileRes = await callClientPlatformApi({
          method: 'GET',
          path: `/api/v1/platform/tenants/${encodeURIComponent(localTenant.tenantId)}`,
          tenantId: localTenant.tenantId,
        });
        const usageRes = await callClientPlatformApi({
          method: 'GET',
          path: `/api/v1/platform/tenants/${encodeURIComponent(localTenant.tenantId)}/usage`,
          tenantId: localTenant.tenantId,
        });
        if (profileRes.ok || usageRes.ok) {
          const mergedRaw: Record<string, unknown> = {
            ...(usageRes.ok && usageRes.data && typeof usageRes.data === 'object'
              ? (usageRes.data as Record<string, unknown>)
              : {}),
            ...(profileRes.ok && profileRes.data && typeof profileRes.data === 'object'
              ? (profileRes.data as Record<string, unknown>)
              : {}),
          };
          const normalized = normalizeRemoteTenantRecord(mergedRaw, localTenant.tenantId, {
            organizationName: localTenant.organizationName,
            primaryDomain: localTenant.primaryDomain,
            contactEmail: localTenant.contactEmail,
          });
          if (normalized) {
            await upsertAndLinkMailharborTenant(normalized);
            fallbackSynced += 1;
            continue;
          }
        }
        fallbackFailed += 1;
      }

      await recordAuditLog({
        adminUserId: req.admin!.id,
        adminEmail: req.admin!.email,
        action: 'tenants.sync_from_mailharbor',
        targetType: 'client_api',
        ipAddress: req.admin!.ipAddress,
        result: fallbackSynced > 0 ? 'success' : 'failure',
        details: {
          statusCode: firstError.statusCode,
          listUnsupported: true,
          fallbackSynced,
          fallbackFailed,
          error: firstError.error ?? null,
        },
      });

      res.json({
        ok: fallbackSynced > 0,
        listEndpointSupported: false,
        statusCode: firstError.statusCode,
        total: existingTenants.length,
        createdCount: 0,
        updatedCount: fallbackSynced,
        linkedCount: fallbackSynced,
        error:
          existingTenants.length > 0 && fallbackSynced > 0
            ? `Synced ${fallbackSynced} existing tenant(s). To auto-discover brand-new unlinked tenants, expose GET /api/v1/platform/tenants on MailHarbor or use Link Tenant ID.`
            : 'MailHarbor does not expose GET /api/v1/platform/tenants yet. Expose that endpoint on MailHarbor for full auto-discovery, or use "Link Tenant ID" with its Canonical Tenant ID.',
      });
      return;
    }

    if (firstError) {
      await recordAuditLog({
        adminUserId: req.admin!.id,
        adminEmail: req.admin!.email,
        action: 'tenants.sync_from_mailharbor',
        targetType: 'client_api',
        ipAddress: req.admin!.ipAddress,
        result: 'failure',
        details: { statusCode: firstError.statusCode, error: firstError.error ?? null },
      });
      res.json({
        ok: false,
        listEndpointSupported: true,
        statusCode: firstError.statusCode,
        error: firstError.error || `MailHarbor returned HTTP ${firstError.statusCode}.`,
      });
      return;
    }

    let createdCount = 0;
    let updatedCount = 0;
    let linkedCount = 0;
    const syncedTenants: Array<{
      tenantId: string;
      organizationName: string;
      created: boolean;
      licenceKey: string | null;
      linkedOk: boolean;
      error?: string;
    }> = [];

    for (const normalized of byTenantId.values()) {
      const outcome = await upsertAndLinkMailharborTenant(normalized);
      if (outcome.created) createdCount += 1;
      else updatedCount += 1;
      if (outcome.clientSync?.ok) linkedCount += 1;
      syncedTenants.push({
        tenantId: outcome.tenant.tenantId,
        organizationName: outcome.tenant.organizationName,
        created: outcome.created,
        licenceKey: outcome.licence?.licenceKey ?? null,
        linkedOk: Boolean(outcome.clientSync?.ok),
        error: outcome.clientSync?.error,
      });
    }

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenants.synced_from_mailharbor',
      targetType: 'client_api',
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { total: syncedTenants.length, createdCount, updatedCount, linkedCount },
    });

    res.json({
      ok: true,
      listEndpointSupported: true,
      total: syncedTenants.length,
      createdCount,
      updatedCount,
      linkedCount,
      results: syncedTenants,
    });
  } catch (error) {
    console.error('Sync from MailHarbor failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to sync tenants from MailHarbor.') });
  }
});

const linkMailharborSchema = z.object({
  tenantId: z
    .string()
    .trim()
    .min(3)
    .max(120)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Tenant ID may only contain letters, numbers, dots, underscores, or hyphens'),
  organizationName: z.string().trim().max(160).optional(),
  primaryDomain: z.string().trim().max(160).optional(),
  contactEmail: z.string().trim().max(200).optional(),
  planCode: z.string().trim().max(64).optional(),
});

// Link a single existing MailHarbor tenant by its Canonical Tenant ID, import it, and push back its active licence & signed entitlement
adminRouter.post('/tenants/link-mailharbor', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const parsed = linkMailharborSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Provide a valid MailHarbor Canonical Tenant ID.' });
      return;
    }

    const tenantId = parsed.data.tenantId;
    const encodedId = encodeURIComponent(tenantId);

    const profileRes = await callClientPlatformApi({
      method: 'GET',
      path: `/api/v1/platform/tenants/${encodedId}`,
      tenantId,
    });

    let usageRes = null;
    if (!profileRes.ok || !profileRes.data || typeof profileRes.data !== 'object') {
      usageRes = await callClientPlatformApi({
        method: 'GET',
        path: `/api/v1/platform/tenants/${encodedId}/usage`,
        tenantId,
      });
    }

    if (!profileRes.ok && !usageRes?.ok) {
      const upstreamStatus = profileRes.statusCode || usageRes?.statusCode || 0;
      const status = upstreamStatus === 404 ? 404 : 502;
      res.status(status).json({
        error:
          status === 404
            ? `MailHarbor did not find tenant "${tenantId}". Verify the Canonical Tenant ID and CLIENT_API_BASE_URL.`
            : profileRes.error || usageRes?.error || `MailHarbor returned HTTP ${upstreamStatus}.`,
      });
      return;
    }

    const mergedRaw: Record<string, unknown> = {
      ...(usageRes?.ok && usageRes.data && typeof usageRes.data === 'object'
        ? (usageRes.data as Record<string, unknown>)
        : {}),
      ...(profileRes.ok && profileRes.data && typeof profileRes.data === 'object'
        ? (profileRes.data as Record<string, unknown>)
        : {}),
    };

    const normalized = normalizeRemoteTenantRecord(mergedRaw, tenantId, {
      organizationName: parsed.data.organizationName || undefined,
      primaryDomain: parsed.data.primaryDomain || undefined,
      contactEmail: parsed.data.contactEmail || undefined,
      planCode: parsed.data.planCode || undefined,
    });

    if (!normalized) {
      res.status(400).json({ error: 'Unable to parse tenant record returned by MailHarbor.' });
      return;
    }

    const outcome = await upsertAndLinkMailharborTenant(normalized);

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.linked_from_mailharbor',
      targetType: 'tenant',
      targetId: outcome.tenant.tenantId,
      ipAddress: req.admin!.ipAddress,
      result: outcome.clientSync?.ok ? 'success' : 'failure',
      details: {
        created: outcome.created,
        licenceKey: outcome.licence?.licenceKey ?? null,
        clientSynced: Boolean(outcome.clientSync?.ok),
        queued: Boolean(outcome.clientSync?.queued),
      },
    });

    res.status(outcome.created ? 201 : 200).json(outcome);
  } catch (error) {
    console.error('Link MailHarbor tenant failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to link MailHarbor tenant.') });
  }
});

adminRouter.post('/tenants/:tenantId/password-reset-link', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    let resetRes = await requestTenantPasswordResetOnClient(tenantId, tenant.contactEmail);
    let autoProvisioned = false;

    if (!resetRes.ok && isTenantNotFoundResponse(resetRes)) {
      const provRes = await provisionTenantOnClient(tenantId, {
        enqueueOnFailure: false,
        sendPasswordResetLink: true,
      });
      if (provRes.ok) {
        autoProvisioned = true;
        const inlineUrl = extractResetUrlFromPayload(provRes.data);
        if (inlineUrl) {
          resetRes = { ...provRes, autoProvisioned: true };
        } else {
          resetRes = await requestTenantPasswordResetOnClient(tenantId, tenant.contactEmail);
        }
      }
    }

    const resetUrl = resetRes.ok ? extractResetUrlFromPayload(resetRes.data) : null;
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.password_reset_requested',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: resetRes.ok ? 'success' : 'failure',
      details: {
        email: tenant.contactEmail,
        statusCode: resetRes.statusCode,
        autoProvisioned,
        hasResetUrl: Boolean(resetUrl),
      },
    });

    if (!resetRes.ok) {
      const unsupported = resetRes.statusCode === 404 || resetRes.statusCode === 405;
      res.status(unsupported ? 501 : 502).json({
        ok: false,
        statusCode: resetRes.statusCode,
        email: tenant.contactEmail,
        error: unsupported
          ? `MailHarbor does not expose POST /api/v1/platform/tenants/${tenantId}/password-reset yet.`
          : resetRes.error || `MailHarbor returned HTTP ${resetRes.statusCode}.`,
      });
      return;
    }

    res.json({
      ok: true,
      email: tenant.contactEmail,
      resetUrl,
      autoProvisioned,
      message: resetUrl
        ? `Password setup link generated for ${tenant.contactEmail}.`
        : `Password reset link sent to ${tenant.contactEmail} via MailHarbor.`,
    });
  } catch (error) {
    console.error('Tenant password reset link failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to send tenant password reset link.') });
  }
});

adminRouter.delete('/tenants/:tenantId', requirePermission('tenants.write'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const [existing] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!existing) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    await db.delete(syncQueue).where(eq(syncQueue.tenantId, tenantId));
    await db.delete(entitlements).where(eq(entitlements.tenantId, tenantId));
    await db.delete(licences).where(eq(licences.tenantId, tenantId));
    await db.delete(tenantSubscriptions).where(eq(tenantSubscriptions.tenantId, tenantId));
    await db.delete(tenants).where(eq(tenants.tenantId, tenantId));

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.deleted',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { organizationName: existing.organizationName },
    });

    res.json({ deleted: true, tenantId });
  } catch (error) {
    console.error('Delete tenant failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to remove tenant.') });
  }
});

adminRouter.get('/tenants/:tenantId', requirePermission('tenants.read'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    const [subscription] = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.tenantId, tenantId));
    const [plan] = subscription
      ? await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, subscription.planId))
      : [];
    const tenantLicences = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenantId))
      .orderBy(desc(licences.issuedAt));
    const tenantEntitlements = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.tenantId, tenantId))
      .orderBy(desc(entitlements.version))
      .limit(10);
    const tenantAudits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.targetId, tenantId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(20);

    res.json({
      tenant,
      subscription: subscription ?? null,
      plan: plan ?? null,
      licences: tenantLicences,
      entitlements: tenantEntitlements,
      auditLogs: tenantAudits,
    });
  } catch (error) {
    console.error('Get tenant detail failed:', error);
    res.status(500).json({ error: 'Unable to load tenant details.' });
  }
});

const suspendSchema = z.object({
  reason: z.string().min(3).max(400),
});

adminRouter.post('/tenants/:tenantId/suspend', requirePermission('tenants.suspend'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const parsed = suspendSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a clear suspension reason (at least 3 characters).' });
      return;
    }
    const [existing] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!existing) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    const [updated] = await db
      .update(tenants)
      .set({
        status: 'suspended',
        suspensionReason: parsed.data.reason.trim(),
        suspendedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(tenants.tenantId, tenantId))
      .returning();

    await db
      .update(tenantSubscriptions)
      .set({ status: 'suspended', updatedAt: new Date() })
      .where(eq(tenantSubscriptions.tenantId, tenantId));

    const clientSync = await callClientTenantApiWithAutoProvision({
      method: 'PATCH',
      path: `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}/status`,
      tenantId,
      eventType: 'tenant.status_updated',
      enqueueOnFailure: true,
      body: { tenantId, status: 'suspended', reason: parsed.data.reason.trim(), preserveData: true },
    });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.suspended',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        reason: parsed.data.reason.trim(),
        clientSynced: clientSync.ok,
        queued: clientSync.queued,
        autoProvisioned: Boolean(clientSync.autoProvisioned),
      },
    });

    res.json({ tenant: updated, clientSync });
  } catch (error) {
    console.error('Suspend tenant failed:', error);
    res.status(500).json({ error: 'Unable to suspend tenant.' });
  }
});

adminRouter.post('/tenants/:tenantId/reactivate', requirePermission('tenants.suspend'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const [existing] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!existing) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    const [updated] = await db
      .update(tenants)
      .set({
        status: 'active',
        suspensionReason: null,
        suspendedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(tenants.tenantId, tenantId))
      .returning();

    await db
      .update(tenantSubscriptions)
      .set({ status: 'active', updatedAt: new Date() })
      .where(eq(tenantSubscriptions.tenantId, tenantId));

    const clientSync = await callClientTenantApiWithAutoProvision({
      method: 'PATCH',
      path: `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}/status`,
      tenantId,
      eventType: 'tenant.status_updated',
      enqueueOnFailure: true,
      body: { tenantId, status: 'active', reason: 'Reactivated by administrator' },
    });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.reactivated',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        clientSynced: clientSync.ok,
        queued: clientSync.queued,
        autoProvisioned: Boolean(clientSync.autoProvisioned),
      },
    });

    res.json({ tenant: updated, clientSync });
  } catch (error) {
    console.error('Reactivate tenant failed:', error);
    res.status(500).json({ error: 'Unable to reactivate tenant.' });
  }
});

adminRouter.post('/tenants/:tenantId/sync', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const [existing] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!existing) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    const result = await callClientTenantApiWithAutoProvision({
      method: 'GET',
      path: `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}/usage`,
      tenantId,
    });

    // Persist synced aggregate usage counts and optional profile metadata from client API
    if (result.ok && result.data && typeof result.data === 'object') {
      const payload = result.data as Record<string, unknown>;
      const usage = (payload['usage'] && typeof payload['usage'] === 'object'
        ? payload['usage']
        : payload) as Record<string, unknown>;
      const profile = (payload['tenant'] && typeof payload['tenant'] === 'object'
        ? payload['tenant']
        : payload) as Record<string, unknown>;
      const updates: Record<string, unknown> = { lastSyncedAt: new Date(), updatedAt: new Date() };
      if (typeof usage['userCount'] === 'number') updates['userCount'] = Math.max(0, Math.floor(usage['userCount']));
      if (typeof usage['primaryMailboxCount'] === 'number') {
        updates['primaryMailboxCount'] = Math.max(0, Math.floor(usage['primaryMailboxCount']));
      }
      if (typeof usage['connectedMailboxCount'] === 'number') {
        updates['connectedMailboxCount'] = Math.max(0, Math.floor(usage['connectedMailboxCount']));
      }
      if (typeof usage['storageUsedMb'] === 'number') {
        updates['storageUsedMb'] = Math.max(0, Math.floor(usage['storageUsedMb']));
      }
      if (typeof profile['organizationName'] === 'string' && profile['organizationName'].trim()) {
        updates['organizationName'] = profile['organizationName'].trim().slice(0, 160);
      }
      if (typeof profile['primaryDomain'] === 'string' && profile['primaryDomain'].trim()) {
        updates['primaryDomain'] = profile['primaryDomain'].trim().toLowerCase().slice(0, 160);
      }
      if (typeof profile['contactEmail'] === 'string' && profile['contactEmail'].includes('@')) {
        updates['contactEmail'] = profile['contactEmail'].trim().toLowerCase().slice(0, 200);
      }
      if (
        typeof profile['status'] === 'string' &&
        ['active', 'suspended', 'grace_period'].includes(profile['status'])
      ) {
        updates['status'] = profile['status'];
      }
      await db.update(tenants).set(updates).where(eq(tenants.tenantId, tenantId));
    }

    // Push latest entitlement & licence state so tenant limits stay aligned with the client app
    const [sub] = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.tenantId, tenantId));
    const [latestLicence] = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenantId))
      .orderBy(desc(licences.issuedAt))
      .limit(1);
    let [latestEntitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.tenantId, tenantId))
      .orderBy(desc(entitlements.version))
      .limit(1);

    const activeLicence = latestLicence?.status === 'active' ? latestLicence : null;

    if (!latestEntitlement && sub) {
      const [plan] = await db
        .select()
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, sub.planId));
      if (plan) {
        latestEntitlement = await issueSignedEntitlement({
          tenantId,
          licenceKey: activeLicence?.licenceKey || makeUnassignedLicenceKey(tenantId),
          plan,
          status: sub.status,
          expiresAt: activeLicence?.expiresAt ?? sub.endsAt ?? null,
          overrides: {
            maxUsers: sub.customMaxUsers,
            maxConnectedAccounts: sub.customMaxConnectedAccounts,
            maxTotalMailboxes: sub.customMaxTotalMailboxes,
            storageLimitMb: sub.customStorageLimitMb,
          },
        });
      }
    }

    const entitlementSync = latestEntitlement
      ? await pushTenantEntitlementToClient({
          tenantId,
          subscription: sub ?? null,
          licence: activeLicence,
          entitlement: latestEntitlement,
          eventType: 'tenant.synced',
          enqueueOnFailure: true,
        })
      : null;

    const [refreshedTenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'tenant.synced',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: result.ok || entitlementSync?.ok ? 'success' : 'failure',
      details: {
        usageOk: result.ok,
        entitlementOk: entitlementSync?.ok ?? false,
        entitlementQueued: entitlementSync?.queued ?? false,
        autoProvisioned: Boolean(result.autoProvisioned || entitlementSync?.autoProvisioned),
      },
    });

    res.json({ tenant: refreshedTenant ?? existing, result, entitlementSync });
  } catch (error) {
    console.error('Tenant sync failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to synchronize tenant details.') });
  }
});

// 3. Plans & Subscriptions
adminRouter.get('/plans', requirePermission('plans.read'), async (_req: AdminRequest, res) => {
  try {
    const plans = await db.select().from(subscriptionPlans).orderBy(subscriptionPlans.priceMonthlyCents);
    const sorted = [...plans].sort((a, b) => {
      if (a.code === 'enterprise' && b.code !== 'enterprise') return 1;
      if (b.code === 'enterprise' && a.code !== 'enterprise') return -1;
      return a.priceMonthlyCents - b.priceMonthlyCents;
    });
    const subs = await db.select().from(tenantSubscriptions);
    const enriched = sorted.map((p) => ({
      ...p,
      subscriberCount: subs.filter((s) => s.planId === p.id).length,
    }));
    res.json({ plans: enriched });
  } catch (error) {
    console.error('List plans failed:', error);
    res.status(500).json({ error: 'Unable to load subscription plans.' });
  }
});

const planSchema = z.object({
  code: z.string().min(2).max(40).regex(/^[a-z0-9_]+$/),
  name: z.string().min(2).max(100),
  description: z.string().min(4).max(500),
  maxUsers: z.number().int().min(1).max(100000),
  maxPrimaryMailboxes: z.number().int().min(1).max(100000),
  maxConnectedAccounts: z.number().int().min(0).max(100000),
  maxTotalMailboxes: z.number().int().min(1).max(200000),
  storageLimitMb: z.number().int().min(100).max(100000000).optional(),
  priceMonthlyCents: z.number().int().min(0).max(10000000),
  currency: z.string().length(3).default('USD'),
  status: z.enum(['active', 'draft', 'archived']),
  isPublic: z.boolean(),
  features: z.object({
    customDomains: z.boolean(),
    externalImapSync: z.boolean(),
    prioritySupport: z.boolean(),
    auditExport: z.boolean(),
    sso: z.boolean(),
    apiAccess: z.boolean(),
  }),
});

adminRouter.post('/plans', requirePermission('plans.write'), async (req: AdminRequest, res) => {
  try {
    const parsed = planSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid plan configuration.' });
      return;
    }
    const [created] = await db
      .insert(subscriptionPlans)
      .values({ ...parsed.data, storageLimitMb: parsed.data.storageLimitMb ?? 5120 })
      .returning();
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'plan.created',
      targetType: 'subscription_plan',
      targetId: created.code,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { maxUsers: created.maxUsers, maxTotalMailboxes: created.maxTotalMailboxes },
    });
    res.status(201).json({ plan: created });
  } catch (error) {
    console.error('Create plan failed:', error);
    res.status(500).json({ error: 'Unable to create plan. Plan code may already exist.' });
  }
});

adminRouter.patch('/plans/:id', requirePermission('plans.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const parsed = planSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid plan update.' });
      return;
    }
    const [updated] = await db
      .update(subscriptionPlans)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(subscriptionPlans.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }

    // Re-issue signed entitlements and push updated limits to every tenant on this plan
    const subscribedTenants = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.planId, updated.id));

    let deliveredCount = 0;
    let queuedCount = 0;

    for (const sub of subscribedTenants) {
      const [latestLicence] = await db
        .select()
        .from(licences)
        .where(eq(licences.tenantId, sub.tenantId))
        .orderBy(desc(licences.issuedAt))
        .limit(1);

      const activeLicence = latestLicence?.status === 'active' ? latestLicence : null;
      const newEntitlement = await issueSignedEntitlement({
        tenantId: sub.tenantId,
        licenceKey: activeLicence?.licenceKey || makeUnassignedLicenceKey(sub.tenantId),
        plan: updated,
        status: sub.status,
        expiresAt: activeLicence?.expiresAt ?? sub.endsAt ?? null,
        overrides: {
          maxUsers: sub.customMaxUsers,
          maxConnectedAccounts: sub.customMaxConnectedAccounts,
          maxTotalMailboxes: sub.customMaxTotalMailboxes,
          storageLimitMb: sub.customStorageLimitMb,
        },
      });

      const syncRes = await pushTenantEntitlementToClient({
        tenantId: sub.tenantId,
        subscription: sub,
        licence: activeLicence,
        entitlement: newEntitlement,
        eventType: 'entitlement.updated',
        enqueueOnFailure: true,
      });

      if (syncRes.ok) deliveredCount += 1;
      else if (syncRes.queued) queuedCount += 1;
    }

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'plan.updated',
      targetType: 'subscription_plan',
      targetId: updated.code,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        maxUsers: updated.maxUsers,
        maxPrimaryMailboxes: updated.maxPrimaryMailboxes,
        maxConnectedAccounts: updated.maxConnectedAccounts,
        maxTotalMailboxes: updated.maxTotalMailboxes,
        storageLimitMb: updated.storageLimitMb,
        priceMonthlyCents: updated.priceMonthlyCents,
        currency: updated.currency,
        syncedTenants: subscribedTenants.length,
        deliveredCount,
        queuedCount,
      },
    });

    res.json({
      plan: updated,
      syncedTenants: subscribedTenants.length,
      deliveredCount,
      queuedCount,
    });
  } catch (error) {
    console.error('Update plan failed:', error);
    res.status(500).json({ error: 'Unable to update subscription plan.' });
  }
});

adminRouter.delete('/plans/:id', requirePermission('plans.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid plan ID.' });
      return;
    }
    const [existing] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, id));
    if (!existing) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }
    if (existing.isDefault || existing.code === 'free') {
      res.status(400).json({ error: 'The default Free plan cannot be deleted.' });
      return;
    }

    const freePlan = await getDefaultPlan();
    const affectedSubs = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.planId, existing.id));

    // Reassign any licences referencing the deleted plan so FK constraints remain valid and tenants revert cleanly
    await db
      .update(licences)
      .set({
        planId: freePlan.id,
        status: 'revoked',
        notes: `Plan "${existing.name}" deleted; tenant reverted to Free plan.`,
        updatedAt: new Date(),
      })
      .where(eq(licences.planId, existing.id));

    let deliveredCount = 0;
    let queuedCount = 0;
    for (const sub of affectedSubs) {
      const reverted = await revertTenantToFreePlan({
        tenantId: sub.tenantId,
        eventType: 'plan.deleted',
        enqueueOnFailure: true,
      });
      if (reverted.clientSync.ok) deliveredCount += 1;
      else if (reverted.clientSync.queued) queuedCount += 1;
    }

    await db.delete(subscriptionPlans).where(eq(subscriptionPlans.id, existing.id));

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'plan.deleted',
      targetType: 'subscription_plan',
      targetId: existing.code,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        name: existing.name,
        revertedTenants: affectedSubs.length,
        deliveredCount,
        queuedCount,
      },
    });

    res.json({
      deleted: true,
      id: existing.id,
      code: existing.code,
      revertedTenants: affectedSubs.length,
      deliveredCount,
      queuedCount,
    });
  } catch (error) {
    console.error('Delete plan failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to delete subscription plan.') });
  }
});

const assignSubscriptionSchema = z.object({
  planId: z.number().int().positive(),
  status: z.enum(['active', 'grace_period', 'suspended', 'cancelled']).default('active'),
  customMaxUsers: z.number().int().min(1).nullable().optional(),
  customMaxConnectedAccounts: z.number().int().min(0).nullable().optional(),
  customMaxTotalMailboxes: z.number().int().min(1).nullable().optional(),
  customStorageLimitMb: z.number().int().min(100).nullable().optional(),
});

adminRouter.put('/subscriptions/:tenantId', requirePermission('subscriptions.write'), async (req: AdminRequest, res) => {
  try {
    const tenantId = req.params['tenantId'];
    const parsed = assignSubscriptionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid subscription update.' });
      return;
    }
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    const [plan] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, parsed.data.planId));
    if (!plan) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }

    const [sub] = await db
      .insert(tenantSubscriptions)
      .values({
        tenantId,
        planId: plan.id,
        status: parsed.data.status,
        customMaxUsers: parsed.data.customMaxUsers ?? null,
        customMaxConnectedAccounts: parsed.data.customMaxConnectedAccounts ?? null,
        customMaxTotalMailboxes: parsed.data.customMaxTotalMailboxes ?? null,
        customStorageLimitMb: parsed.data.customStorageLimitMb ?? null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: tenantSubscriptions.tenantId,
        set: {
          planId: plan.id,
          status: parsed.data.status,
          customMaxUsers: parsed.data.customMaxUsers ?? null,
          customMaxConnectedAccounts: parsed.data.customMaxConnectedAccounts ?? null,
          customMaxTotalMailboxes: parsed.data.customMaxTotalMailboxes ?? null,
          customStorageLimitMb: parsed.data.customStorageLimitMb ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    const [latestLicence] = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenantId))
      .orderBy(desc(licences.issuedAt))
      .limit(1);

    const activeLicence = latestLicence?.status === 'active' ? latestLicence : null;
    const entitlement = await issueSignedEntitlement({
      tenantId,
      licenceKey: activeLicence?.licenceKey || makeUnassignedLicenceKey(tenantId),
      plan,
      status: sub.status,
      overrides: {
        maxUsers: sub.customMaxUsers,
        maxConnectedAccounts: sub.customMaxConnectedAccounts,
        maxTotalMailboxes: sub.customMaxTotalMailboxes,
        storageLimitMb: sub.customStorageLimitMb,
      },
    });

    const clientSync = await pushTenantEntitlementToClient({
      tenantId,
      subscription: sub,
      licence: activeLicence,
      entitlement,
      eventType: 'subscription.updated',
      enqueueOnFailure: true,
    });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'subscription.updated',
      targetType: 'tenant',
      targetId: tenantId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { planCode: plan.code, entitlementVersion: entitlement.version, queued: clientSync.queued },
    });

    res.json({ subscription: sub, entitlement, clientSync });
  } catch (error) {
    console.error('Subscription update failed:', error);
    res.status(500).json({ error: 'Unable to update tenant subscription.' });
  }
});

// 4. Licences Management
adminRouter.get('/licences', requirePermission('licences.read'), async (_req: AdminRequest, res) => {
  try {
    const rows = await db.select().from(licences).orderBy(desc(licences.issuedAt));
    const allTenants = await db.select().from(tenants);
    const allPlans = await db.select().from(subscriptionPlans);
    const allEntitlements = await db.select().from(entitlements).orderBy(desc(entitlements.version));
    const tenantMap = new Map(allTenants.map((t) => [t.tenantId, t]));
    const planMap = new Map(allPlans.map((p) => [p.id, p]));
    const entByLicenceKey = new Map<string, typeof allEntitlements[number]>();
    const entByTenant = new Map<string, typeof allEntitlements[number]>();
    for (const ent of allEntitlements) {
      if (!entByLicenceKey.has(ent.licenceKey)) entByLicenceKey.set(ent.licenceKey, ent);
      if (!entByTenant.has(ent.tenantId)) entByTenant.set(ent.tenantId, ent);
    }
    res.json({
      licences: rows.map((l) => {
        const latestEnt = entByLicenceKey.get(l.licenceKey) ?? entByTenant.get(l.tenantId) ?? null;
        return {
          ...l,
          organizationName: tenantMap.get(l.tenantId)?.organizationName || l.tenantId,
          planName: planMap.get(l.planId)?.name || 'Unknown',
          planCode: planMap.get(l.planId)?.code || 'unknown',
          syncedToClientAt: latestEnt?.syncedToClientAt ?? null,
          entitlementVersion: latestEnt?.version ?? null,
        };
      }),
    });
  } catch (error) {
    console.error('List licences failed:', error);
    res.status(500).json({ error: 'Unable to load licences.' });
  }
});

const createLicenceSchema = z.object({
  tenantId: z.string().min(2),
  planId: z.number().int().positive(),
  expiresAt: z.string().datetime().nullable().optional(),
  notes: z.string().max(400).optional(),
});

adminRouter.post('/licences', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const parsed = createLicenceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid licence payload.' });
      return;
    }
    const [plan] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, parsed.data.planId));
    if (!plan) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, parsed.data.tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    const now = new Date();
    const expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null;
    const licenceKey = generateLicenceKey();
    const signature = signEntitlementPayload({
      licenceKey,
      tenantId: tenant.tenantId,
      planCode: plan.code,
      status: 'active',
      issuedAt: now.toISOString(),
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
    });

    const [created] = await db
      .insert(licences)
      .values({
        licenceKey,
        tenantId: tenant.tenantId,
        planId: plan.id,
        status: 'active',
        issuedAt: now,
        expiresAt,
        signature,
        notes: parsed.data.notes || null,
      })
      .returning();

    // Reflect the provisioned licence's plan and expiry immediately on the tenant account subscription
    const [subscription] = await db
      .insert(tenantSubscriptions)
      .values({
        tenantId: tenant.tenantId,
        planId: plan.id,
        status: 'active',
        startsAt: now,
        endsAt: expiresAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: tenantSubscriptions.tenantId,
        set: {
          planId: plan.id,
          status: 'active',
          endsAt: expiresAt,
          updatedAt: now,
        },
      })
      .returning();

    const entitlement = await issueSignedEntitlement({
      tenantId: tenant.tenantId,
      licenceKey: created.licenceKey,
      plan,
      status: 'active',
      expiresAt,
    });

    const clientSync = await pushTenantEntitlementToClient({
      tenantId: tenant.tenantId,
      subscription,
      licence: created,
      entitlement,
      eventType: 'licence.issued',
      enqueueOnFailure: true,
    });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'licence.created',
      targetType: 'licence',
      targetId: created.licenceKey,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        tenantId: tenant.tenantId,
        planCode: plan.code,
        clientSynced: clientSync.ok,
        queued: clientSync.queued,
      },
    });

    res.status(201).json({ licence: created, subscription, entitlement, clientSync });
  } catch (error) {
    console.error('Create licence failed:', error);
    res.status(500).json({ error: 'Unable to issue licence.' });
  }
});

adminRouter.post('/licences/sync-active', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const allLicences = await db.select().from(licences).orderBy(desc(licences.issuedAt));
    const activeByTenant = new Map<string, typeof allLicences[number]>();
    for (const lic of allLicences) {
      if (lic.status === 'active' && !activeByTenant.has(lic.tenantId)) {
        activeByTenant.set(lic.tenantId, lic);
      }
    }

    let delivered = 0;
    let queued = 0;
    const results: Array<{
      licenceKey: string;
      tenantId: string;
      valid: boolean;
      status: string;
      signatureVerified: boolean;
      ok: boolean;
      queued: boolean;
      error?: string;
    }> = [];

    for (const lic of activeByTenant.values()) {
      const [sub] = await db
        .select()
        .from(tenantSubscriptions)
        .where(eq(tenantSubscriptions.tenantId, lic.tenantId));
      const [plan] = await db
        .select()
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, lic.planId));
      let [entitlement] = await db
        .select()
        .from(entitlements)
        .where(eq(entitlements.licenceKey, lic.licenceKey))
        .orderBy(desc(entitlements.version))
        .limit(1);

      const expired = lic.expiresAt !== null && lic.expiresAt < new Date();
      const effectiveStatus = expired ? 'expired' : lic.status;

      if (!entitlement && plan) {
        entitlement = await issueSignedEntitlement({
          tenantId: lic.tenantId,
          licenceKey: lic.licenceKey,
          plan,
          status: effectiveStatus,
          expiresAt: lic.expiresAt,
          overrides: sub
            ? {
                maxUsers: sub.customMaxUsers,
                maxConnectedAccounts: sub.customMaxConnectedAccounts,
                maxTotalMailboxes: sub.customMaxTotalMailboxes,
                storageLimitMb: sub.customStorageLimitMb,
              }
            : undefined,
        });
      }

      let signatureVerified = true;
      if (entitlement) {
        const signable = buildSignableEntitlementObject({
          tenantId: entitlement.tenantId,
          licenceKey: entitlement.licenceKey,
          planCode: entitlement.planCode,
          maxUsers: entitlement.maxUsers,
          maxPrimaryMailboxes: entitlement.maxPrimaryMailboxes,
          maxConnectedAccounts: entitlement.maxConnectedAccounts,
          maxTotalMailboxes: entitlement.maxTotalMailboxes,
          storageLimitMb: entitlement.storageLimitMb,
          features: entitlement.features,
          status: entitlement.status,
          version: entitlement.version,
          issuedAt: entitlement.issuedAt,
          expiresAt: entitlement.expiresAt,
        });
        signatureVerified = verifyEntitlementSignature(signable, entitlement.signature);
      }

      const syncRes = entitlement
        ? await pushTenantEntitlementToClient({
            tenantId: lic.tenantId,
            subscription: sub ?? null,
            licence: lic,
            entitlement,
            eventType: 'licence.synced',
            enqueueOnFailure: true,
          })
        : { ok: false, queued: false, error: 'Missing plan or entitlement record.' };

      if (syncRes.ok) delivered += 1;
      else if (syncRes.queued) queued += 1;

      results.push({
        licenceKey: lic.licenceKey,
        tenantId: lic.tenantId,
        valid: effectiveStatus === 'active' && signatureVerified,
        status: effectiveStatus,
        signatureVerified,
        ok: syncRes.ok,
        queued: syncRes.queued,
        error: syncRes.error,
      });
    }

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'licence.bulk_synced',
      targetType: 'licence',
      targetId: 'active_tenants',
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { total: results.length, delivered, queued },
    });

    res.json({ total: results.length, delivered, queued, results });
  } catch (error) {
    console.error('Bulk licence sync failed:', error);
    res.status(500).json({ error: 'Unable to synchronize active licences.' });
  }
});

adminRouter.post('/licences/:id/sync', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const [licence] = await db.select().from(licences).where(eq(licences.id, id));
    if (!licence) {
      res.status(404).json({ error: 'Licence not found.' });
      return;
    }

    const [sub] = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.tenantId, licence.tenantId));
    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, licence.planId));

    const expired = licence.expiresAt !== null && licence.expiresAt < new Date();
    const effectiveStatus = expired ? 'expired' : licence.status;

    let [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.licenceKey, licence.licenceKey))
      .orderBy(desc(entitlements.version))
      .limit(1);

    if (!entitlement && plan) {
      entitlement = await issueSignedEntitlement({
        tenantId: licence.tenantId,
        licenceKey: licence.licenceKey,
        plan,
        status: effectiveStatus,
        expiresAt: licence.expiresAt,
        overrides: sub
          ? {
              maxUsers: sub.customMaxUsers,
              maxConnectedAccounts: sub.customMaxConnectedAccounts,
              maxTotalMailboxes: sub.customMaxTotalMailboxes,
              storageLimitMb: sub.customStorageLimitMb,
            }
          : undefined,
      });
    }

    let signatureVerified = true;
    if (entitlement) {
      const signable = buildSignableEntitlementObject({
        tenantId: entitlement.tenantId,
        licenceKey: entitlement.licenceKey,
        planCode: entitlement.planCode,
        maxUsers: entitlement.maxUsers,
        maxPrimaryMailboxes: entitlement.maxPrimaryMailboxes,
        maxConnectedAccounts: entitlement.maxConnectedAccounts,
        maxTotalMailboxes: entitlement.maxTotalMailboxes,
        storageLimitMb: entitlement.storageLimitMb,
        features: entitlement.features,
        status: entitlement.status,
        version: entitlement.version,
        issuedAt: entitlement.issuedAt,
        expiresAt: entitlement.expiresAt,
      });
      signatureVerified = verifyEntitlementSignature(signable, entitlement.signature);
    }

    const clientSync = entitlement
      ? await pushTenantEntitlementToClient({
          tenantId: licence.tenantId,
          subscription: sub ?? null,
          licence,
          entitlement,
          eventType: 'licence.synced',
          enqueueOnFailure: true,
        })
      : { ok: false, configured: false, queued: false, error: 'No entitlement record available for this licence.' };

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'licence.synced',
      targetType: 'licence',
      targetId: licence.licenceKey,
      ipAddress: req.admin!.ipAddress,
      result: clientSync.ok ? 'success' : 'failure',
      details: {
        tenantId: licence.tenantId,
        valid: effectiveStatus === 'active' && signatureVerified,
        signatureVerified,
        queued: clientSync.queued,
      },
    });

    res.json({
      licence,
      valid: effectiveStatus === 'active' && signatureVerified,
      status: effectiveStatus,
      signatureVerified,
      entitlement: entitlement ?? null,
      clientSync,
    });
  } catch (error) {
    console.error('Licence sync failed:', error);
    res.status(500).json({ error: 'Unable to synchronize licence.' });
  }
});

adminRouter.post('/licences/:id/status', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const status = String(req.body?.status || '');
    if (!['active', 'suspended', 'revoked', 'expired'].includes(status)) {
      res.status(400).json({ error: 'Invalid licence status.' });
      return;
    }
    const [updated] = await db
      .update(licences)
      .set({ status, updatedAt: new Date() })
      .where(eq(licences.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Licence not found.' });
      return;
    }

    if (status === 'revoked') {
      const reverted = await revertTenantToFreePlan({
        tenantId: updated.tenantId,
        eventType: 'licence.revoked',
        enqueueOnFailure: true,
      });

      await recordAuditLog({
        adminUserId: req.admin!.id,
        adminEmail: req.admin!.email,
        action: 'licence.revoked',
        targetType: 'licence',
        targetId: updated.licenceKey,
        ipAddress: req.admin!.ipAddress,
        result: 'success',
        details: {
          tenantId: updated.tenantId,
          revertedToPlan: reverted.freePlan.code,
          clientSynced: reverted.clientSync.ok,
          queued: reverted.clientSync.queued,
        },
      });
      res.json({
        licence: updated,
        subscription: reverted.subscription,
        entitlement: reverted.entitlement,
        revertedToFree: true,
        clientSync: reverted.clientSync,
      });
      return;
    }

    const subStatus =
      status === 'active'
        ? 'active'
        : status === 'suspended'
          ? 'suspended'
          : 'grace_period';

    const subUpdateValues: Record<string, unknown> = { status: subStatus, updatedAt: new Date() };
    if (status === 'active') {
      subUpdateValues['planId'] = updated.planId;
      subUpdateValues['endsAt'] = updated.expiresAt;
    }

    const [sub] = await db
      .update(tenantSubscriptions)
      .set(subUpdateValues)
      .where(eq(tenantSubscriptions.tenantId, updated.tenantId))
      .returning();

    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, updated.planId));

    const entitlement = plan
      ? await issueSignedEntitlement({
          tenantId: updated.tenantId,
          licenceKey: updated.licenceKey,
          plan,
          status: updated.status,
          expiresAt: updated.expiresAt,
          overrides: sub
            ? {
                maxUsers: sub.customMaxUsers,
                maxConnectedAccounts: sub.customMaxConnectedAccounts,
                maxTotalMailboxes: sub.customMaxTotalMailboxes,
                storageLimitMb: sub.customStorageLimitMb,
              }
            : undefined,
        })
      : null;

    const clientSync = entitlement
      ? await pushTenantEntitlementToClient({
          tenantId: updated.tenantId,
          subscription: sub ?? null,
          licence: updated,
          entitlement,
          eventType: 'licence.status_updated',
          enqueueOnFailure: true,
        })
      : null;

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: `licence.${status}`,
      targetType: 'licence',
      targetId: updated.licenceKey,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { clientSynced: clientSync?.ok ?? false, queued: clientSync?.queued ?? false },
    });
    res.json({ licence: updated, entitlement, clientSync });
  } catch (error) {
    console.error('Licence status update failed:', error);
    res.status(500).json({ error: 'Unable to update licence status.' });
  }
});

adminRouter.delete('/licences/:id', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid licence ID.' });
      return;
    }
    const [existing] = await db.select().from(licences).where(eq(licences.id, id));
    if (!existing) {
      res.status(404).json({ error: 'Licence not found.' });
      return;
    }

    // Revert the tenant to the Free plan BEFORE deleting the licence's old entitlement rows
    // so the new entitlement version strictly increments instead of resetting to v1 (preventing 409 errors).
    const reverted = await revertTenantToFreePlan({
      tenantId: existing.tenantId,
      eventType: 'licence.deleted',
      enqueueOnFailure: true,
    });

    await db.delete(entitlements).where(eq(entitlements.licenceKey, existing.licenceKey));
    await db.delete(licences).where(eq(licences.id, id));

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'licence.deleted',
      targetType: 'licence',
      targetId: existing.licenceKey,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        tenantId: existing.tenantId,
        planId: existing.planId,
        revertedToPlan: reverted.freePlan.code,
        clientSynced: reverted.clientSync.ok,
        queued: reverted.clientSync.queued,
      },
    });

    res.json({
      deleted: true,
      id,
      licenceKey: existing.licenceKey,
      tenantId: existing.tenantId,
      revertedToFree: true,
      subscription: reverted.subscription,
      entitlement: reverted.entitlement,
      clientSync: reverted.clientSync,
    });
  } catch (error) {
    console.error('Delete licence failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to delete licence.') });
  }
});

adminRouter.post('/licences/:id/renew', requirePermission('licences.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const months = Math.min(Math.max(Number(req.body?.months || 12), 1), 60);
    const [existing] = await db.select().from(licences).where(eq(licences.id, id));
    if (!existing) {
      res.status(404).json({ error: 'Licence not found.' });
      return;
    }
    const baseDate = existing.expiresAt && existing.expiresAt > new Date() ? existing.expiresAt : new Date();
    const newExpiry = new Date(baseDate);
    newExpiry.setMonth(newExpiry.getMonth() + months);

    const [updated] = await db
      .update(licences)
      .set({ status: 'active', expiresAt: newExpiry, renewedAt: new Date(), updatedAt: new Date() })
      .where(eq(licences.id, id))
      .returning();

    const [sub] = await db
      .update(tenantSubscriptions)
      .set({ status: 'active', endsAt: newExpiry, updatedAt: new Date() })
      .where(eq(tenantSubscriptions.tenantId, updated.tenantId))
      .returning();

    const [plan] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.id, updated.planId));

    const entitlement = plan
      ? await issueSignedEntitlement({
          tenantId: updated.tenantId,
          licenceKey: updated.licenceKey,
          plan,
          status: 'active',
          expiresAt: newExpiry,
          overrides: sub
            ? {
                maxUsers: sub.customMaxUsers,
                maxConnectedAccounts: sub.customMaxConnectedAccounts,
                maxTotalMailboxes: sub.customMaxTotalMailboxes,
                storageLimitMb: sub.customStorageLimitMb,
              }
            : undefined,
        })
      : null;

    const clientSync = entitlement
      ? await pushTenantEntitlementToClient({
          tenantId: updated.tenantId,
          subscription: sub ?? null,
          licence: updated,
          entitlement,
          eventType: 'licence.renewed',
          enqueueOnFailure: true,
        })
      : null;

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'licence.renewed',
      targetType: 'licence',
      targetId: updated.licenceKey,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: {
        months,
        expiresAt: newExpiry.toISOString(),
        clientSynced: clientSync?.ok ?? false,
        queued: clientSync?.queued ?? false,
      },
    });
    res.json({ licence: updated, entitlement, clientSync });
  } catch (error) {
    console.error('Licence renewal failed:', error);
    res.status(500).json({ error: 'Unable to renew licence.' });
  }
});

adminRouter.post('/licences/validate', requirePermission('licences.read'), async (req: AdminRequest, res) => {
  try {
    const licenceKey = String(req.body?.licenceKey || '').trim();
    const [licence] = await db.select().from(licences).where(eq(licences.licenceKey, licenceKey));
    if (!licence) {
      res.json({ valid: false, reason: 'Licence key not found.' });
      return;
    }
    const [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.licenceKey, licence.licenceKey))
      .orderBy(desc(entitlements.version))
      .limit(1);

    const expired = licence.expiresAt !== null && licence.expiresAt < new Date();
    let signatureVerified = true;
    if (entitlement) {
      const signable = buildSignableEntitlementObject({
        tenantId: entitlement.tenantId,
        licenceKey: entitlement.licenceKey,
        planCode: entitlement.planCode,
        maxUsers: entitlement.maxUsers,
        maxPrimaryMailboxes: entitlement.maxPrimaryMailboxes,
        maxConnectedAccounts: entitlement.maxConnectedAccounts,
        maxTotalMailboxes: entitlement.maxTotalMailboxes,
        storageLimitMb: entitlement.storageLimitMb,
        features: entitlement.features,
        status: entitlement.status,
        version: entitlement.version,
        issuedAt: entitlement.issuedAt,
        expiresAt: entitlement.expiresAt,
      });
      signatureVerified = verifyEntitlementSignature(signable, entitlement.signature);
    }

    res.json({
      valid: licence.status === 'active' && !expired && signatureVerified,
      status: expired ? 'expired' : licence.status,
      signatureVerified,
      licence,
      entitlement: entitlement ?? null,
    });
  } catch (error) {
    console.error('Licence validation error:', error);
    res.status(500).json({ error: 'Unable to validate licence.' });
  }
});

// 5. Administrators & RBAC
adminRouter.get('/roles', requirePermission('admins.read'), async (_req: AdminRequest, res) => {
  try {
    const roles = await db.select().from(adminRoles).orderBy(desc(adminRoles.rank));
    const permissions = await db.select().from(adminPermissions).orderBy(adminPermissions.category, adminPermissions.code);
    const mappings = await db.select().from(adminRolePermissions);
    res.json({
      roles: roles.map((r) => ({
        ...r,
        permissionCodes: mappings
          .filter((m) => m.roleId === r.id)
          .map((m) => permissions.find((p) => p.id === m.permissionId)?.code)
          .filter(Boolean),
      })),
      permissions,
    });
  } catch (error) {
    console.error('List roles failed:', error);
    res.status(500).json({ error: 'Unable to load RBAC roles.' });
  }
});

adminRouter.get('/administrators', requirePermission('admins.read'), async (_req: AdminRequest, res) => {
  try {
    const rows = await db
      .select({
        id: adminUsers.id,
        email: adminUsers.email,
        fullName: adminUsers.fullName,
        status: adminUsers.status,
        mfaEnabled: adminUsers.mfaEnabled,
        failedLoginAttempts: adminUsers.failedLoginAttempts,
        lockedUntil: adminUsers.lockedUntil,
        lastLoginAt: adminUsers.lastLoginAt,
        lastLoginIp: adminUsers.lastLoginIp,
        createdAt: adminUsers.createdAt,
        roleId: adminRoles.id,
        roleCode: adminRoles.code,
        roleName: adminRoles.name,
      })
      .from(adminUsers)
      .innerJoin(adminRoles, eq(adminUsers.roleId, adminRoles.id))
      .orderBy(adminUsers.id);

    const activeSessions = await db
      .select({
        adminUserId: adminSessions.adminUserId,
        count: sql<number>`count(*)::int`,
      })
      .from(adminSessions)
      .where(isNull(adminSessions.revokedAt))
      .groupBy(adminSessions.adminUserId);

    const sessionMap = new Map(activeSessions.map((s) => [s.adminUserId, s.count]));
    res.json({
      administrators: rows.map((u) => ({
        ...u,
        activeSessionCount: sessionMap.get(u.id) ?? 0,
      })),
    });
  } catch (error) {
    console.error('List admins failed:', error);
    res.status(500).json({ error: 'Unable to load administrators.' });
  }
});

const createAdminSchema = z.object({
  email: z.string().email().max(200),
  fullName: z.string().min(2).max(120),
  roleId: z.number().int().positive(),
  password: z.string().min(10).max(128).optional(),
});

adminRouter.post('/administrators', requirePermission('admins.write'), async (req: AdminRequest, res) => {
  try {
    const parsed = createAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid administrator input.' });
      return;
    }
    const email = parsed.data.email.toLowerCase().trim();
    const existing = await db.select().from(adminUsers).where(eq(adminUsers.email, email));
    if (existing.length > 0) {
      res.status(409).json({ error: 'An administrator with that email already exists.' });
      return;
    }
    const passwordHash = parsed.data.password ? await hashPassword(parsed.data.password) : null;
    const [created] = await db
      .insert(adminUsers)
      .values({
        email,
        fullName: parsed.data.fullName.trim(),
        roleId: parsed.data.roleId,
        passwordHash,
        status: 'active',
      })
      .returning({
        id: adminUsers.id,
        email: adminUsers.email,
        fullName: adminUsers.fullName,
        roleId: adminUsers.roleId,
        status: adminUsers.status,
      });

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.user_created',
      targetType: 'admin_user',
      targetId: String(created.id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { email: created.email, roleId: created.roleId },
    });
    res.status(201).json({ administrator: created });
  } catch (error) {
    console.error('Create admin failed:', error);
    res.status(500).json({ error: 'Unable to create administrator account.' });
  }
});

adminRouter.patch('/administrators/:id', requirePermission('admins.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (typeof req.body?.roleId === 'number') updates['roleId'] = req.body.roleId;
    if (typeof req.body?.status === 'string' && ['active', 'disabled'].includes(req.body.status)) {
      if (id === req.admin!.id && req.body.status === 'disabled') {
        res.status(400).json({ error: 'You cannot disable your own active Super Administrator account.' });
        return;
      }
      updates['status'] = req.body.status;
      if (req.body.status === 'active') {
        updates['failedLoginAttempts'] = 0;
        updates['lockedUntil'] = null;
      }
    }
    const [updated] = await db
      .update(adminUsers)
      .set(updates)
      .where(eq(adminUsers.id, id))
      .returning({
        id: adminUsers.id,
        email: adminUsers.email,
        roleId: adminUsers.roleId,
        status: adminUsers.status,
      });
    if (!updated) {
      res.status(404).json({ error: 'Administrator not found.' });
      return;
    }
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.role_or_status_changed',
      targetType: 'admin_user',
      targetId: String(updated.id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: updates,
    });
    res.json({ administrator: updated });
  } catch (error) {
    console.error('Update admin failed:', error);
    res.status(500).json({ error: 'Unable to update administrator.' });
  }
});

adminRouter.post('/administrators/:id/sessions/revoke', requirePermission('admins.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    await db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(eq(adminSessions.adminUserId, id));
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.sessions_revoked',
      targetType: 'admin_user',
      targetId: String(id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ ok: true });
  } catch (error) {
    console.error('Revoke sessions failed:', error);
    res.status(500).json({ error: 'Unable to revoke sessions.' });
  }
});

adminRouter.post('/administrators/:id/reset-link', requirePermission('admins.write'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.id, id));
    if (!user) {
      res.status(404).json({ error: 'Administrator not found.' });
      return;
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await db.insert(passwordResetTokens).values({
      adminUserId: user.id,
      tokenHash: sha256Hex(token),
      expiresAt,
    });
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.password_reset_token_issued',
      targetType: 'admin_user',
      targetId: String(user.id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ token, expiresAt, email: user.email });
  } catch (error) {
    console.error('Issue reset token failed:', error);
    res.status(500).json({ error: 'Unable to generate reset token.' });
  }
});

// 6. Platform Integration & Monitoring
adminRouter.get('/integrations/overview', requirePermission('integrations.read'), async (_req: AdminRequest, res) => {
  try {
    const credentials = await db.select().from(integrationCredentials).orderBy(integrationCredentials.id);
    const logs = await db.select().from(apiRequestLogs).orderBy(desc(apiRequestLogs.createdAt)).limit(60);
    const queue = await db.select().from(syncQueue).orderBy(desc(syncQueue.createdAt)).limit(50);
    const clientBaseUrl = await getSettingValue<string>(
      'client_api_base_url',
      process.env['CLIENT_API_BASE_URL'] || '',
    );
    const lastSuccess = logs.find((l) => l.statusCode >= 200 && l.statusCode < 300)?.createdAt ?? null;
    let jwtConfig: ReturnType<typeof getPublicJwtMetadata> | null = null;
    let jwtConfigError: string | null = null;
    try {
      jwtConfig = getPublicJwtMetadata();
    } catch (err) {
      jwtConfigError = err instanceof Error ? err.message : 'Unable to load asymmetric JWT configuration.';
    }
    res.json({
      clientApiConfigured: Boolean(clientBaseUrl && clientBaseUrl.trim().length > 0),
      clientApiBaseUrl: clientBaseUrl || null,
      lastSuccessfulSync: lastSuccess,
      inboundKeyId: getPlatformKeyId(),
      jwtConfig,
      jwtConfigError,
      credentials,
      logs,
      syncQueue: queue,
    });
  } catch (error) {
    console.error('Integration overview failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to load integration monitoring.') });
  }
});

// Public Key & JWT metadata for pasting into MailHarbor's PLATFORM_ADMIN_PUBLIC_KEY_PEM (NEVER exposes private key!)
adminRouter.get('/integrations/jwt-config', requirePermission('integrations.read'), (_req: AdminRequest, res) => {
  try {
    res.json(getPublicJwtMetadata());
  } catch (error) {
    res.status(500).json({ error: describeAdminError(error, 'Unable to load JWT configuration.') });
  }
});

// Live self-test of asymmetric JWT signing & verification matching MailHarbor's contract
adminRouter.post('/integrations/test-jwt-roundtrip', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const meta = getPublicJwtMetadata();
    const method = String(req.body?.method || 'GET');
    const path = String(req.body?.path || '/api/v1/platform/health');
    const sampleBody = method === 'GET' ? '' : JSON.stringify({ planCode: 'free', maxUsers: 1, maxTotalMailboxes: 4 });
    const signed = signAsymmetricJwt({
      method,
      path,
      bodyHash: sha256Hex(sampleBody),
    });
    const verification = verifyAsymmetricJwt(signed.token, {
      publicKeyPem: meta.publicKeyPem,
      expectedIssuer: meta.issuer,
      expectedAudience: meta.audience,
      allowedAlgorithms: [meta.algorithm],
    });
    res.json({
      algorithm: meta.algorithm,
      keyId: meta.keyId,
      issuer: meta.issuer,
      audience: meta.audience,
      header: signed.header,
      payload: signed.payload,
      tokenPreview: `${signed.token.slice(0, 48)}…${signed.token.slice(-18)}`,
      verification,
    });
  } catch (error) {
    console.error('JWT roundtrip test failed:', error);
    res.status(500).json({ error: 'Unable to run asymmetric JWT verification test.' });
  }
});

adminRouter.post('/integrations/probe', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const result = await callClientPlatformApi({
      method: 'GET',
      path: '/api/v1/platform/health',
    });
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'integration.health_probed',
      targetType: 'client_api',
      ipAddress: req.admin!.ipAddress,
      result: result.ok ? 'success' : 'failure',
      details: { statusCode: result.statusCode, error: result.error ?? null },
    });
    res.json({ result });
  } catch (error) {
    console.error('Probe failed:', error);
    res.status(500).json({ error: describeAdminError(error, 'Unable to probe client API.') });
  }
});

adminRouter.post('/integrations/sync-queue/:id/retry', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const outcome = await retrySyncQueueItem(id);
    if (!outcome.found) {
      res.status(404).json({ error: 'Sync queue item not found.' });
      return;
    }
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'integration.sync_retried',
      targetType: 'sync_queue',
      targetId: String(id),
      ipAddress: req.admin!.ipAddress,
      result: outcome.result.ok ? 'success' : 'failure',
    });
    res.json(outcome);
  } catch (error) {
    console.error('Retry sync queue failed:', error);
    res.status(500).json({ error: 'Unable to retry synchronization item.' });
  }
});

adminRouter.post('/integrations/credentials/:id/revoke', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params['id']);
    const [updated] = await db
      .update(integrationCredentials)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(integrationCredentials.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'Credential metadata record not found.' });
      return;
    }
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'integration.credential_revoked',
      targetType: 'integration_credential',
      targetId: updated.keyId,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ credential: updated });
  } catch (error) {
    console.error('Revoke credential failed:', error);
    res.status(500).json({ error: 'Unable to revoke credential.' });
  }
});

// Self-test signed inbound provisioning flow (exercises real HMAC signature + nonce + idempotency!)
adminRouter.post('/integrations/simulate-signed-call', requirePermission('integrations.manage'), async (req: AdminRequest, res) => {
  try {
    const testId = `tnt_api_${crypto.randomBytes(4).toString('hex')}`;
    const payload = {
      tenantId: String(req.body?.tenantId || testId),
      organizationName: String(req.body?.organizationName || 'Northwind Mail Demo Org'),
      primaryDomain: String(req.body?.primaryDomain || 'northwind.example.org'),
      contactEmail: String(req.body?.contactEmail || 'admin@northwind.example.org'),
    };
    const rawBody = JSON.stringify(payload);
    const path = '/api/v1/platform/tenants';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const idemKey = String(req.body?.idempotencyKey || `idem_${crypto.randomUUID()}`);
    const signature = signPlatformRequest(
      { method: 'POST', path, timestamp, nonce, rawBody },
      getPlatformSigningSecret(),
    );

    const localPort = Number(process.env['PORT'] || 3000);
    const apiRes = await fetch(`http://127.0.0.1:${localPort}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Platform-Key-Id': getPlatformKeyId(),
        'X-Platform-Timestamp': timestamp,
        'X-Platform-Nonce': nonce,
        'X-Platform-Signature': signature,
        'X-Idempotency-Key': idemKey,
      },
      body: rawBody,
    });
    const responseBody = await apiRes.json();

    res.json({
      request: {
        method: 'POST',
        path,
        headers: {
          'X-Platform-Key-Id': getPlatformKeyId(),
          'X-Platform-Timestamp': timestamp,
          'X-Platform-Nonce': nonce,
          'X-Platform-Signature': signature,
          'X-Idempotency-Key': idemKey,
        },
        body: payload,
      },
      responseStatus: apiRes.status,
      idempotentReplay: apiRes.headers.get('x-idempotent-replay') === 'true',
      responseBody,
    });
  } catch (error) {
    console.error('Signed request simulation failed:', error);
    res.status(500).json({ error: 'Unable to execute signed provisioning test.' });
  }
});

// 7. Immutable Audit Logs (Read & CSV Export only — never editable)
adminRouter.get('/audit-logs', requirePermission('audit.read'), async (req: AdminRequest, res) => {
  try {
    const search = String(req.query['search'] || '').trim().toLowerCase();
    const resultFilter = String(req.query['result'] || 'all').trim();
    const rows = await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(250);
    const filtered = rows.filter((r) => {
      if (resultFilter !== 'all' && r.result !== resultFilter) return false;
      if (!search) return true;
      return (
        r.action.toLowerCase().includes(search) ||
        r.adminEmail.toLowerCase().includes(search) ||
        (r.targetId || '').toLowerCase().includes(search) ||
        r.targetType.toLowerCase().includes(search)
      );
    });
    res.json({ logs: filtered });
  } catch (error) {
    console.error('Load audit logs failed:', error);
    res.status(500).json({ error: 'Unable to load audit logs.' });
  }
});

adminRouter.get('/audit-logs/export', requirePermission('audit.read'), async (req: AdminRequest, res) => {
  try {
    const rows = await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(1000);
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['id', 'timestamp', 'admin_email', 'action', 'target_type', 'target_id', 'ip_address', 'result', 'details'].join(',');
    const lines = rows.map((r) =>
      [r.id, r.createdAt.toISOString(), r.adminEmail, r.action, r.targetType, r.targetId, r.ipAddress, r.result, JSON.stringify(r.details ?? {})]
        .map(esc)
        .join(','),
    );
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'audit.exported_csv',
      targetType: 'audit_logs',
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { rows: rows.length },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mailcore-audit-logs.csv"');
    res.send([header, ...lines].join('\n'));
  } catch (error) {
    console.error('Audit CSV export failed:', error);
    res.status(500).json({ error: 'Unable to export audit logs.' });
  }
});

// 8. Platform Settings
adminRouter.get('/settings', requirePermission('settings.read'), async (_req: AdminRequest, res) => {
  try {
    const rows = await db.select().from(platformSettings).orderBy(platformSettings.key);
    const settings = await getAllSettingsMap();
    res.json({ settings, definitions: rows });
  } catch (error) {
    console.error('Load settings failed:', error);
    res.status(500).json({ error: 'Unable to load platform settings.' });
  }
});

adminRouter.put('/settings', requirePermission('settings.write'), async (req: AdminRequest, res) => {
  try {
    const payload = req.body as Record<string, unknown>;
    const allowedKeys = new Set([
      'client_api_base_url',
      'session_timeout_minutes',
      'max_failed_login_attempts',
      'lockout_minutes',
      'ip_allowlist_enabled',
      'ip_allowlist_cidrs',
      'provisioning_grace_period_hours',
      'api_timeout_ms',
      'api_retry_max_attempts',
      'mfa_required_for_super_admin',
      'default_free_plan_code',
    ]);

    const updatedKeys: string[] = [];
    for (const [key, rawValue] of Object.entries(payload || {})) {
      if (!allowedKeys.has(key)) continue;
      const value =
        key === 'client_api_base_url' && typeof rawValue === 'string'
          ? normalizeClientBaseUrl(rawValue)
          : rawValue;
      await db
        .update(platformSettings)
        .set({ value, updatedByAdminId: req.admin!.id, updatedAt: new Date() })
        .where(eq(platformSettings.key, key));
      if (key === 'client_api_base_url') {
        await setPlatformSettingUpsert(
          'mailharbor_list_tenants_unsupported_url',
          '',
          'Caches MailHarbor URLs that do not expose GET /api/v1/platform/tenants to avoid repeated 405 probes.',
          req.admin!.id,
        );
      }
      updatedKeys.push(key);
    }

    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'settings.updated',
      targetType: 'platform_settings',
      ipAddress: req.admin!.ipAddress,
      result: 'success',
      details: { updatedKeys },
    });

    const settings = await getAllSettingsMap();
    res.json({ settings, updatedKeys });
  } catch (error) {
    console.error('Save settings failed:', error);
    res.status(500).json({ error: 'Unable to save platform settings.' });
  }
});
