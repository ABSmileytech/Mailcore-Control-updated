import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.ts';
import {
  apiRequestLogs,
  entitlements,
  licences,
  subscriptionPlans,
  tenantSubscriptions,
  tenants,
} from '../db/schema.ts';
import { recordAuditLog } from './audit.ts';
import {
  requirePlatformSignature,
  saveIdempotencyResponse,
  type AdminRequest,
} from './auth-middleware.ts';
import { verifyEntitlementSignature } from './crypto.ts';
import {
  buildSignableEntitlementObject,
  issueSignedEntitlement,
  makeUnassignedLicenceKey,
  provisionTenantIdempotent,
  signEntitlementAsymmetricToken,
} from './entitlements.ts';

export const platformRouter = Router();

const provisionSchema = z.object({
  tenantId: z.string().min(3).max(120).regex(/^[a-zA-Z0-9._-]+$/),
  organizationName: z.string().min(2).max(160),
  primaryDomain: z.string().min(3).max(160),
  contactEmail: z.string().email().max(200),
  planCode: z.string().max(64).optional(),
  userCount: z.number().int().min(0).max(100000).optional(),
  primaryMailboxCount: z.number().int().min(0).max(100000).optional(),
  connectedMailboxCount: z.number().int().min(0).max(100000).optional(),
  storageUsedMb: z.number().int().min(0).max(100000000).optional(),
});

const statusSchema = z.object({
  status: z.enum(['active', 'suspended', 'grace_period']),
  reason: z.string().max(400).optional(),
});

const usageSchema = z.object({
  userCount: z.number().int().min(0).max(100000),
  primaryMailboxCount: z.number().int().min(0).max(100000),
  connectedMailboxCount: z.number().int().min(0).max(100000),
  storageUsedMb: z.number().int().min(0).max(100000000),
});

const subscriptionUpdateSchema = z.object({
  planCode: z.string().min(1).max(64),
  status: z.enum(['active', 'grace_period', 'suspended', 'cancelled']).optional(),
});

const validateLicenceSchema = z.object({
  licenceKey: z.string().min(4).max(120),
  signature: z.string().min(16).max(256).optional(),
});

async function logSuccess(req: AdminRequest, statusCode: number, startedAt: number, tenantId?: string) {
  await db.insert(apiRequestLogs).values({
    direction: 'inbound',
    method: req.method,
    endpoint: req.originalUrl.split('?')[0],
    tenantId: tenantId ?? null,
    statusCode,
    latencyMs: Date.now() - startedAt,
    idempotencyKey: String(req.headers['x-idempotency-key'] || '') || null,
    keyId: String(req.headers['x-platform-key-id'] || '') || null,
    errorMessage: null,
  });
}

// Enforce allowed HTTP methods before auth so wrong methods return a clean 405 instead of 401/404
const ALLOWED_METHODS_BY_ROUTE: Array<{ pattern: RegExp; methods: string[] }> = [
  { pattern: /^\/health\/?$/, methods: ['GET'] },
  { pattern: /^\/plans\/?$/, methods: ['GET'] },
  { pattern: /^\/tenants\/?$/, methods: ['POST'] },
  { pattern: /^\/licences\/validate\/?$/, methods: ['POST'] },
  { pattern: /^\/tenants\/[^/]+\/?$/, methods: ['GET'] },
  { pattern: /^\/tenants\/[^/]+\/status\/?$/, methods: ['PATCH'] },
  { pattern: /^\/tenants\/[^/]+\/subscription\/?$/, methods: ['PUT'] },
  { pattern: /^\/tenants\/[^/]+\/usage\/?$/, methods: ['GET', 'POST'] },
];

platformRouter.use((req, res, next) => {
  if (req.method === 'OPTIONS') {
    next();
    return;
  }
  const routePath = req.path;
  const matched = ALLOWED_METHODS_BY_ROUTE.find((entry) => entry.pattern.test(routePath));
  if (matched && !matched.methods.includes(req.method)) {
    res.setHeader('Allow', matched.methods.join(', '));
    res.status(405).json({
      error: `Method ${req.method} is not allowed on this endpoint. Use ${matched.methods.join(' or ')}.`,
      code: 'METHOD_NOT_ALLOWED',
      allowedMethods: matched.methods,
    });
    return;
  }
  next();
});

// All /api/v1/platform/* routes require HMAC-SHA256 signature + timestamp + nonce replay check
platformRouter.use(requirePlatformSignature);

platformRouter.get('/health', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  await logSuccess(req, 200, startedAt);
  res.json({
    status: 'healthy',
    service: 'mailcore-super-admin',
    apiVersion: 'v1',
    timestamp: new Date().toISOString(),
  });
});

platformRouter.get('/plans', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const allPlans = await db.select().from(subscriptionPlans).orderBy(subscriptionPlans.priceMonthlyCents);
    const activePlans = allPlans
      .filter((p) => p.status === 'active' && p.isPublic)
      .sort((a, b) => {
        if (a.code === 'enterprise' && b.code !== 'enterprise') return 1;
        if (b.code === 'enterprise' && a.code !== 'enterprise') return -1;
        return a.priceMonthlyCents - b.priceMonthlyCents;
      })
      .map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        description: p.description,
        priceMonthlyCents: p.priceMonthlyCents,
        currency: p.currency,
        maxUsers: p.maxUsers,
        maxPrimaryMailboxes: p.maxPrimaryMailboxes,
        maxConnectedAccounts: p.maxConnectedAccounts,
        maxTotalMailboxes: p.maxTotalMailboxes,
        features: p.features,
        isDefault: p.isDefault,
        isPublic: p.isPublic,
        status: p.status,
      }));
    await logSuccess(req, 200, startedAt);
    res.json({ plans: activePlans });
  } catch (error) {
    console.error('Platform plans fetch failed:', error);
    res.status(500).json({ error: 'Failed to retrieve subscription plans.' });
  }
});

platformRouter.post('/tenants', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const parsed = provisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tenant provisioning payload.' });
      return;
    }

    const result = await provisionTenantIdempotent({
      ...parsed.data,
      source: 'client_api',
    });

    const responseBody = {
      idempotent: !result.created,
      tenant: {
        tenantId: result.tenant.tenantId,
        organizationName: result.tenant.organizationName,
        primaryDomain: result.tenant.primaryDomain,
        contactEmail: result.tenant.contactEmail,
        status: result.tenant.status,
        registeredAt: result.tenant.registeredAt,
      },
      subscription: result.subscription,
      licence: result.licence
        ? {
            licenceKey: result.licence.licenceKey,
            status: result.licence.status,
            issuedAt: result.licence.issuedAt,
            expiresAt: result.licence.expiresAt,
            signature: result.licence.signature,
          }
        : null,
      entitlement: result.entitlement
        ? {
            ...result.entitlement,
            entitlementToken: signEntitlementAsymmetricToken(result.entitlement).token,
          }
        : null,
    };

    const statusCode = result.created ? 201 : 200;
    await saveIdempotencyResponse(
      String(req.headers['x-idempotency-key'] || ''),
      req.originalUrl.split('?')[0],
      req.method,
      req.rawBody || '',
      statusCode,
      responseBody,
    );

    if (result.created) {
      await recordAuditLog({
        adminEmail: `api:${String(req.headers['x-platform-key-id'] || 'client')}`,
        action: 'tenant.provisioned_via_api',
        targetType: 'tenant',
        targetId: result.tenant.tenantId,
        result: 'success',
        details: { organizationName: result.tenant.organizationName, planCode: result.entitlement?.planCode },
      });
    }

    await logSuccess(req, statusCode, startedAt, result.tenant.tenantId);
    res.status(statusCode).json(responseBody);
  } catch (error) {
    console.error('Platform tenant provisioning failed:', error);
    res.status(500).json({ error: 'Tenant provisioning failed.' });
  }
});

platformRouter.get('/tenants/:tenantId', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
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
    const [licence] = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenantId))
      .orderBy(desc(licences.issuedAt))
      .limit(1);
    const [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.tenantId, tenantId))
      .orderBy(desc(entitlements.version))
      .limit(1);

    await logSuccess(req, 200, startedAt, tenantId);
    res.json({
      tenant,
      subscription: subscription ?? null,
      licence: licence ?? null,
      entitlement: entitlement
        ? {
            ...entitlement,
            entitlementToken: signEntitlementAsymmetricToken(entitlement).token,
          }
        : null,
    });
  } catch (error) {
    console.error('Platform get tenant failed:', error);
    res.status(500).json({ error: 'Failed to retrieve tenant.' });
  }
});

platformRouter.patch('/tenants/:tenantId/status', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const tenantId = req.params['tenantId'];
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid status update.' });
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
        status: parsed.data.status,
        suspensionReason: parsed.data.status === 'suspended' ? parsed.data.reason || 'Suspended via client API' : null,
        suspendedAt: parsed.data.status === 'suspended' ? new Date() : null,
        lastSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(tenants.tenantId, tenantId))
      .returning();

    await recordAuditLog({
      adminEmail: `api:${String(req.headers['x-platform-key-id'] || 'client')}`,
      action: `tenant.status_${parsed.data.status}_via_api`,
      targetType: 'tenant',
      targetId: tenantId,
      result: 'success',
      details: { reason: parsed.data.reason ?? null },
    });

    const responseBody = { tenant: updated };
    await saveIdempotencyResponse(
      String(req.headers['x-idempotency-key'] || ''),
      req.originalUrl.split('?')[0],
      req.method,
      req.rawBody || '',
      200,
      responseBody,
    );
    await logSuccess(req, 200, startedAt, tenantId);
    res.json(responseBody);
  } catch (error) {
    console.error('Platform status patch failed:', error);
    res.status(500).json({ error: 'Failed to update tenant status.' });
  }
});

platformRouter.put('/tenants/:tenantId/subscription', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const tenantId = req.params['tenantId'];
    const parsed = subscriptionUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid subscription update payload.' });
      return;
    }
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    const [plan] = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.code, parsed.data.planCode));
    if (!plan) {
      res.status(404).json({ error: 'Subscription plan not found.' });
      return;
    }
    const [sub] = await db
      .insert(tenantSubscriptions)
      .values({
        tenantId,
        planId: plan.id,
        status: parsed.data.status || 'active',
        startsAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: tenantSubscriptions.tenantId,
        set: { planId: plan.id, status: parsed.data.status || 'active', updatedAt: new Date() },
      })
      .returning();

    const [licence] = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenantId))
      .orderBy(desc(licences.issuedAt))
      .limit(1);

    const entitlement = await issueSignedEntitlement({
      tenantId,
      licenceKey: licence?.status === 'active' ? licence.licenceKey : makeUnassignedLicenceKey(tenantId),
      plan,
      status: sub.status,
    });

    let entitlementToken: string | null = null;
    try {
      entitlementToken = signEntitlementAsymmetricToken(entitlement).token;
    } catch {
      entitlementToken = null;
    }

    const responseBody = {
      subscription: sub,
      entitlement: entitlementToken ? { ...entitlement, entitlementToken } : entitlement,
    };
    await saveIdempotencyResponse(
      String(req.headers['x-idempotency-key'] || ''),
      req.originalUrl.split('?')[0],
      req.method,
      req.rawBody || '',
      200,
      responseBody,
    );
    await logSuccess(req, 200, startedAt, tenantId);
    res.json(responseBody);
  } catch (error) {
    console.error('Platform subscription update failed:', error);
    res.status(500).json({ error: 'Failed to update subscription.' });
  }
});

platformRouter.get('/tenants/:tenantId/usage', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const tenantId = req.params['tenantId'];
    const [tenant] = await db.select().from(tenants).where(eq(tenants.tenantId, tenantId));
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }
    const [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.tenantId, tenantId))
      .orderBy(desc(entitlements.version))
      .limit(1);
    await logSuccess(req, 200, startedAt, tenantId);
    res.json({
      tenantId,
      usage: {
        userCount: tenant.userCount,
        primaryMailboxCount: tenant.primaryMailboxCount,
        connectedMailboxCount: tenant.connectedMailboxCount,
        totalMailboxCount: tenant.primaryMailboxCount + tenant.connectedMailboxCount,
        storageUsedMb: tenant.storageUsedMb,
        lastSyncedAt: tenant.lastSyncedAt,
      },
      limits: entitlement
        ? {
            maxUsers: entitlement.maxUsers,
            maxPrimaryMailboxes: entitlement.maxPrimaryMailboxes,
            maxConnectedAccounts: entitlement.maxConnectedAccounts,
            maxTotalMailboxes: entitlement.maxTotalMailboxes,
            storageLimitMb: entitlement.storageLimitMb,
          }
        : null,
    });
  } catch (error) {
    console.error('Platform usage fetch failed:', error);
    res.status(500).json({ error: 'Failed to fetch usage.' });
  }
});

platformRouter.post('/tenants/:tenantId/usage', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const tenantId = req.params['tenantId'];
    const parsed = usageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid usage report.' });
      return;
    }
    const [updated] = await db
      .update(tenants)
      .set({
        userCount: parsed.data.userCount,
        primaryMailboxCount: parsed.data.primaryMailboxCount,
        connectedMailboxCount: parsed.data.connectedMailboxCount,
        storageUsedMb: parsed.data.storageUsedMb,
        lastSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(tenants.tenantId, tenantId))
      .returning();

    if (!updated) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    await logSuccess(req, 200, startedAt, tenantId);
    res.json({ ok: true, tenantId, lastSyncedAt: updated.lastSyncedAt });
  } catch (error) {
    console.error('Platform usage push failed:', error);
    res.status(500).json({ error: 'Failed to record tenant usage.' });
  }
});

platformRouter.post('/licences/validate', async (req: AdminRequest, res) => {
  const startedAt = Date.now();
  try {
    const parsed = validateLicenceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid licence validation request.' });
      return;
    }
    const [licence] = await db
      .select()
      .from(licences)
      .where(eq(licences.licenceKey, parsed.data.licenceKey));
    if (!licence) {
      await logSuccess(req, 200, startedAt);
      res.json({ valid: false, reason: 'Licence key not found.' });
      return;
    }
    const expired = licence.expiresAt !== null && licence.expiresAt < new Date();
    const [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.licenceKey, licence.licenceKey))
      .orderBy(desc(entitlements.version))
      .limit(1);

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

    await logSuccess(req, 200, startedAt, licence.tenantId);
    res.json({
      valid: licence.status === 'active' && !expired && signatureVerified,
      status: expired ? 'expired' : licence.status,
      signatureVerified,
      tenantId: licence.tenantId,
      expiresAt: licence.expiresAt,
      entitlement: entitlement ?? null,
    });
  } catch (error) {
    console.error('Licence validation error:', error);
    res.status(500).json({ error: 'Failed to validate licence.' });
  }
});
