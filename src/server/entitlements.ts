import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  entitlements,
  licences,
  subscriptionPlans,
  tenantSubscriptions,
  tenants,
  type PlanFeatures,
} from '../db/schema.ts';
import { generateLicenceKey, signEntitlementPayload } from './crypto.ts';
import { signAsymmetricJwt } from './asymmetric-jwt.ts';
import { getSettingValue } from './audit.ts';

export function isPlaceholderLicenceKey(key: string | null | undefined): boolean {
  if (!key) return true;
  const trimmed = key.trim().toUpperCase();
  return trimmed === 'UNASSIGNED' || trimmed.startsWith('UNASSIGNED-');
}

export function makeUnassignedLicenceKey(tenantId: string): string {
  const hash = crypto.createHash('sha256').update(`unassigned:${tenantId}`).digest('hex').slice(0, 12).toUpperCase();
  return `UNASSIGNED-${hash}`;
}

export function signEntitlementAsymmetricToken(entitlement: {
  tenantId: string;
  licenceKey: string;
  planCode: string;
  maxUsers: number;
  maxPrimaryMailboxes: number;
  maxConnectedAccounts: number;
  maxTotalMailboxes: number;
  storageLimitMb: number;
  features: PlanFeatures;
  status: string;
  version: number;
  issuedAt: Date | string;
  expiresAt: Date | string | null;
}) {
  return signAsymmetricJwt(
    {
      type: 'entitlement',
      tenantId: entitlement.tenantId,
      licenceKey: entitlement.licenceKey,
      planCode: entitlement.planCode,
      limits: {
        maxUsers: entitlement.maxUsers,
        maxPrimaryMailboxes: entitlement.maxPrimaryMailboxes,
        maxConnectedAccounts: entitlement.maxConnectedAccounts,
        maxTotalMailboxes: entitlement.maxTotalMailboxes,
        storageLimitMb: entitlement.storageLimitMb,
      },
      features: entitlement.features,
      status: entitlement.status,
      version: entitlement.version,
      entitlementIssuedAt:
        entitlement.issuedAt instanceof Date ? entitlement.issuedAt.toISOString() : entitlement.issuedAt,
      entitlementExpiresAt:
        entitlement.expiresAt instanceof Date ? entitlement.expiresAt.toISOString() : entitlement.expiresAt,
    },
    { ttlSeconds: 3600 },
  );
}

export interface ProvisionTenantInput {
  tenantId: string;
  organizationName: string;
  primaryDomain: string;
  contactEmail: string;
  source: 'client_api' | 'admin_console';
  planCode?: string;
  userCount?: number;
  primaryMailboxCount?: number;
  connectedMailboxCount?: number;
  storageUsedMb?: number;
}

export interface SignedEntitlementView {
  id: number;
  tenantId: string;
  licenceKey: string;
  planCode: string;
  maxUsers: number;
  maxPrimaryMailboxes: number;
  maxConnectedAccounts: number;
  maxTotalMailboxes: number;
  storageLimitMb: number;
  features: PlanFeatures;
  status: string;
  version: number;
  issuedAt: string;
  expiresAt: string | null;
  signature: string;
}

export function buildSignableEntitlementObject(row: {
  tenantId: string;
  licenceKey: string;
  planCode: string;
  maxUsers: number;
  maxPrimaryMailboxes: number;
  maxConnectedAccounts: number;
  maxTotalMailboxes: number;
  storageLimitMb: number;
  features: PlanFeatures;
  status: string;
  version: number;
  issuedAt: Date;
  expiresAt: Date | null;
}): Record<string, unknown> {
  return {
    tenantId: row.tenantId,
    licenceKey: row.licenceKey,
    planCode: row.planCode,
    maxUsers: row.maxUsers,
    maxPrimaryMailboxes: row.maxPrimaryMailboxes,
    maxConnectedAccounts: row.maxConnectedAccounts,
    maxTotalMailboxes: row.maxTotalMailboxes,
    storageLimitMb: row.storageLimitMb,
    features: row.features,
    status: row.status,
    version: row.version,
    issuedAt: row.issuedAt.toISOString(),
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  };
}

export async function getDefaultPlan() {
  const defaultCode = await getSettingValue<string>('default_free_plan_code', 'free');
  const [byCode] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.code, defaultCode));
  if (byCode) return byCode;

  const [byFlag] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.isDefault, true));
  if (byFlag) return byFlag;

  const [firstActive] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.status, 'active'));
  if (!firstActive) {
    throw new Error('No active subscription plan available.');
  }
  return firstActive;
}

export async function issueSignedEntitlement(params: {
  tenantId: string;
  licenceKey: string;
  plan: typeof subscriptionPlans.$inferSelect;
  status: string;
  expiresAt?: Date | null;
  minVersion?: number;
  overrides?: {
    maxUsers?: number | null;
    maxConnectedAccounts?: number | null;
    maxTotalMailboxes?: number | null;
    storageLimitMb?: number | null;
  };
}): Promise<typeof entitlements.$inferSelect> {
  const existing = await db
    .select({ version: entitlements.version })
    .from(entitlements)
    .where(eq(entitlements.tenantId, params.tenantId))
    .orderBy(desc(entitlements.version))
    .limit(1);

  const localNext = existing.length > 0 ? existing[0].version + 1 : 1;
  const nextVersion =
    typeof params.minVersion === 'number' && Number.isFinite(params.minVersion)
      ? Math.max(localNext, Math.floor(params.minVersion))
      : localNext;
  const maxUsers = params.overrides?.maxUsers ?? params.plan.maxUsers;
  const maxPrimaryMailboxes = params.plan.maxPrimaryMailboxes;
  const maxConnectedAccounts = params.overrides?.maxConnectedAccounts ?? params.plan.maxConnectedAccounts;
  const maxTotalMailboxes =
    params.overrides?.maxTotalMailboxes ??
    Math.max(params.plan.maxTotalMailboxes, maxPrimaryMailboxes + maxConnectedAccounts);
  const storageLimitMb = params.overrides?.storageLimitMb ?? params.plan.storageLimitMb;
  const issuedAt = new Date();
  const expiresAt = params.expiresAt ?? null;

  const signable = buildSignableEntitlementObject({
    tenantId: params.tenantId,
    licenceKey: params.licenceKey,
    planCode: params.plan.code,
    maxUsers,
    maxPrimaryMailboxes,
    maxConnectedAccounts,
    maxTotalMailboxes,
    storageLimitMb,
    features: params.plan.features,
    status: params.status,
    version: nextVersion,
    issuedAt,
    expiresAt,
  });

  const signature = signEntitlementPayload(signable);

  const [inserted] = await db
    .insert(entitlements)
    .values({
      tenantId: params.tenantId,
      licenceKey: params.licenceKey,
      planCode: params.plan.code,
      maxUsers,
      maxPrimaryMailboxes,
      maxConnectedAccounts,
      maxTotalMailboxes,
      storageLimitMb,
      features: params.plan.features,
      status: params.status,
      version: nextVersion,
      signature,
      issuedAt,
      expiresAt,
    })
    .returning();

  return inserted;
}

export async function provisionTenantIdempotent(input: ProvisionTenantInput) {
  const existingTenant = await db
    .select()
    .from(tenants)
    .where(eq(tenants.tenantId, input.tenantId))
    .limit(1);

  if (existingTenant.length > 0) {
    const tenant = existingTenant[0];
    const [sub] = await db
      .select()
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.tenantId, tenant.tenantId));
    const [licence] = await db
      .select()
      .from(licences)
      .where(eq(licences.tenantId, tenant.tenantId))
      .orderBy(desc(licences.issuedAt))
      .limit(1);
    const [entitlement] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.tenantId, tenant.tenantId))
      .orderBy(desc(entitlements.version))
      .limit(1);

    return {
      created: false,
      tenant,
      subscription: sub ?? null,
      licence: licence ?? null,
      entitlement: entitlement ?? null,
    };
  }

  let plan: typeof subscriptionPlans.$inferSelect | undefined;
  if (input.planCode) {
    const [selected] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.code, input.planCode));
    plan = selected;
  }
  if (!plan) {
    plan = await getDefaultPlan();
  }

  const now = new Date();
  const [tenant] = await db
    .insert(tenants)
    .values({
      tenantId: input.tenantId,
      organizationName: input.organizationName,
      primaryDomain: input.primaryDomain.toLowerCase(),
      contactEmail: input.contactEmail.toLowerCase(),
      status: 'active',
      source: input.source,
      userCount: input.userCount ?? 1,
      primaryMailboxCount: input.primaryMailboxCount ?? 1,
      connectedMailboxCount: input.connectedMailboxCount ?? 0,
      storageUsedMb: input.storageUsedMb ?? 0,
      registeredAt: now,
      lastSyncedAt: input.source === 'client_api' ? now : null,
    })
    .returning();

  const [subscription] = await db
    .insert(tenantSubscriptions)
    .values({
      tenantId: tenant.tenantId,
      planId: plan.id,
      status: 'active',
      startsAt: now,
      endsAt: null,
      autoRenew: true,
    })
    .returning();

  const licenceKey = generateLicenceKey();
  const licenceSigPayload = {
    licenceKey,
    tenantId: tenant.tenantId,
    planCode: plan.code,
    status: 'active',
    issuedAt: now.toISOString(),
    expiresAt: null,
  };
  const [licence] = await db
    .insert(licences)
    .values({
      licenceKey,
      tenantId: tenant.tenantId,
      planId: plan.id,
      status: 'active',
      issuedAt: now,
      expiresAt: null,
      signature: signEntitlementPayload(licenceSigPayload),
      notes: plan.priceMonthlyCents === 0 ? 'Stage 1 Free Plan active licence (no payment required).' : 'Issued during provisioning.',
    })
    .returning();

  const entitlement = await issueSignedEntitlement({
    tenantId: tenant.tenantId,
    licenceKey: licence.licenceKey,
    plan,
    status: 'active',
    expiresAt: null,
  });

  return {
    created: true,
    tenant,
    subscription,
    licence,
    entitlement,
  };
}

export async function getLatestTenantEntitlement(tenantId: string) {
  const [latest] = await db
    .select()
    .from(entitlements)
    .where(eq(entitlements.tenantId, tenantId))
    .orderBy(desc(entitlements.version))
    .limit(1);
  return latest ?? null;
}
