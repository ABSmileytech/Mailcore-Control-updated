import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  adminPermissions,
  adminRolePermissions,
  adminRoles,
  integrationCredentials,
  platformSettings,
  subscriptionPlans,
} from '../db/schema.ts';
import { getClientKeyId, getClientSigningSecret, getPlatformKeyId, getPlatformSigningSecret, sha256Hex } from './crypto.ts';

export const PERMISSION_DEFINITIONS = [
  { code: 'dashboard.read', category: 'Overview', description: 'View platform dashboard metrics and integration status' },
  { code: 'tenants.read', category: 'Tenants', description: 'View tenant registry, counts, and subscription summaries' },
  { code: 'tenants.write', category: 'Tenants', description: 'Provision and update tenant metadata' },
  { code: 'tenants.suspend', category: 'Tenants', description: 'Suspend and reactivate tenant accounts' },
  { code: 'plans.read', category: 'Plans', description: 'View subscription plans and entitlement definitions' },
  { code: 'plans.write', category: 'Plans', description: 'Create and modify subscription plans and limits' },
  { code: 'subscriptions.read', category: 'Subscriptions', description: 'View tenant subscriptions and assigned entitlements' },
  { code: 'subscriptions.write', category: 'Subscriptions', description: 'Assign plans and customize tenant entitlement overrides' },
  { code: 'licences.read', category: 'Licences', description: 'View platform licences and validate signatures' },
  { code: 'licences.write', category: 'Licences', description: 'Create, renew, suspend, and revoke licences' },
  { code: 'admins.read', category: 'Administrators', description: 'View administrator accounts, roles, and active sessions' },
  { code: 'admins.write', category: 'Administrators', description: 'Create administrators, change roles, and revoke sessions' },
  { code: 'integrations.read', category: 'Integrations', description: 'View API monitoring logs, sync queue, and credentials metadata' },
  { code: 'integrations.manage', category: 'Integrations', description: 'Retry sync jobs, probe client API, and rotate credential metadata' },
  { code: 'audit.read', category: 'Audit', description: 'Read and export immutable administrative audit logs' },
  { code: 'settings.read', category: 'Settings', description: 'View platform configuration and security policy' },
  { code: 'settings.write', category: 'Settings', description: 'Update platform configuration, IP rules, and session policies' },
] as const;

export const ROLE_DEFINITIONS = [
  {
    code: 'super_admin',
    name: 'Super Administrator',
    description: 'Complete platform control including security policies, administrator roles, plans, licences, and integrations.',
    rank: 100,
    permissions: PERMISSION_DEFINITIONS.map((p) => p.code),
  },
  {
    code: 'platform_admin',
    name: 'Platform Administrator',
    description: 'Manages tenants, subscriptions, plans, licences, and client API synchronization without admin role or security policy authority.',
    rank: 75,
    permissions: [
      'dashboard.read',
      'tenants.read',
      'tenants.write',
      'tenants.suspend',
      'plans.read',
      'plans.write',
      'subscriptions.read',
      'subscriptions.write',
      'licences.read',
      'licences.write',
      'integrations.read',
      'integrations.manage',
      'audit.read',
      'settings.read',
    ],
  },
  {
    code: 'support_admin',
    name: 'Support Administrator',
    description: 'Views tenant records, subscriptions, licences, and integration health; can suspend or reactivate tenants during incidents.',
    rank: 50,
    permissions: [
      'dashboard.read',
      'tenants.read',
      'tenants.suspend',
      'plans.read',
      'subscriptions.read',
      'licences.read',
      'integrations.read',
      'audit.read',
    ],
  },
  {
    code: 'read_only_admin',
    name: 'Read-Only Administrator',
    description: 'Strictly read-only access to dashboard metrics, tenant summaries, plans, licences, monitoring, and audit logs.',
    rank: 10,
    permissions: [
      'dashboard.read',
      'tenants.read',
      'plans.read',
      'subscriptions.read',
      'licences.read',
      'integrations.read',
      'audit.read',
      'settings.read',
    ],
  },
] as const;

export const DEFAULT_PLATFORM_SETTINGS: Array<{ key: string; value: unknown; description: string }> = [
  { key: 'client_api_base_url', value: process.env['CLIENT_API_BASE_URL'] || '', description: 'Base URL of the independent customer-facing webmail backend API' },
  { key: 'session_timeout_minutes', value: 60, description: 'Automatic session expiration duration in minutes' },
  { key: 'max_failed_login_attempts', value: 5, description: 'Maximum consecutive failed logins before temporary account lockout' },
  { key: 'lockout_minutes', value: 15, description: 'Account lockout duration after exceeding failed login attempts' },
  { key: 'ip_allowlist_enabled', value: false, description: 'Restrict administrator console access to configured IPv4 addresses or CIDR blocks' },
  { key: 'ip_allowlist_cidrs', value: [], description: 'Permitted IPv4 addresses or CIDR ranges when IP restriction is enabled' },
  { key: 'provisioning_grace_period_hours', value: 48, description: 'Temporary grace period allowed while client provisioning retries complete' },
  { key: 'api_timeout_ms', value: 8000, description: 'Timeout in milliseconds for outbound server-to-server client API requests' },
  { key: 'api_retry_max_attempts', value: 5, description: 'Maximum retry attempts for queued synchronization events' },
  { key: 'mfa_required_for_super_admin', value: false, description: 'Require verified TOTP multi-factor authentication for Super Administrator sign-ins' },
  { key: 'default_free_plan_code', value: 'free', description: 'Default plan code automatically assigned to newly provisioned tenants' },
];

let seedPromise: Promise<void> | null = null;

export async function ensureBaseSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = runSeed().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

async function runSeed(): Promise<void> {
  // 1. Permissions
  for (const perm of PERMISSION_DEFINITIONS) {
    await db
      .insert(adminPermissions)
      .values(perm)
      .onConflictDoNothing({ target: adminPermissions.code });
  }

  const allPerms = await db.select().from(adminPermissions);
  const permByCode = new Map(allPerms.map((p) => [p.code, p.id]));

  // 2. Roles & Mappings
  for (const roleDef of ROLE_DEFINITIONS) {
    await db
      .insert(adminRoles)
      .values({
        code: roleDef.code,
        name: roleDef.name,
        description: roleDef.description,
        rank: roleDef.rank,
      })
      .onConflictDoNothing({ target: adminRoles.code });

    const [roleRow] = await db.select().from(adminRoles).where(eq(adminRoles.code, roleDef.code));
    if (roleRow) {
      for (const permCode of roleDef.permissions) {
        const permId = permByCode.get(permCode);
        if (permId) {
          await db
            .insert(adminRolePermissions)
            .values({ roleId: roleRow.id, permissionId: permId })
            .onConflictDoNothing();
        }
      }
    }
  }

  // 3. Canonical Naira (NGN) Subscription Plans (upserted so existing DBs update cleanly)
  const CANONICAL_PLANS = [
    {
      code: 'free',
      name: 'Free',
      description: 'Profile, single signature, contacts & dark mode. Up to 4 connected mailboxes and 1 workspace user.',
      maxUsers: 1,
      maxPrimaryMailboxes: 1,
      maxConnectedAccounts: 3,
      maxTotalMailboxes: 4,
      storageLimitMb: 5120,
      features: {
        customDomains: false,
        externalImapSync: true,
        prioritySupport: false,
        auditExport: false,
        sso: false,
        apiAccess: false,
      },
      priceMonthlyCents: 0,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      isDefault: true,
    },
    {
      code: 'starter',
      name: 'Starter',
      description: 'Up to 5 connected mailboxes, multiple email signatures, CSV contact import, and two-factor authentication (TOTP).',
      maxUsers: 1,
      maxPrimaryMailboxes: 1,
      maxConnectedAccounts: 4,
      maxTotalMailboxes: 5,
      storageLimitMb: 10240,
      features: {
        customDomains: false,
        externalImapSync: true,
        prioritySupport: false,
        auditExport: false,
        sso: false,
        apiAccess: false,
      },
      priceMonthlyCents: 250000,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      isDefault: false,
    },
    {
      code: 'professional',
      name: 'Professional',
      description: 'Up to 10 connected mailboxes, business workspace (up to 3 users), mailbox assignment & permissions, and advanced audit logs.',
      maxUsers: 3,
      maxPrimaryMailboxes: 3,
      maxConnectedAccounts: 7,
      maxTotalMailboxes: 10,
      storageLimitMb: 25600,
      features: {
        customDomains: true,
        externalImapSync: true,
        prioritySupport: false,
        auditExport: true,
        sso: false,
        apiAccess: false,
      },
      priceMonthlyCents: 500000,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      isDefault: false,
    },
    {
      code: 'business',
      name: 'Business',
      description: 'Up to 25 connected mailboxes, up to 10 team members, custom branding & priority support, and multiple workspaces.',
      maxUsers: 10,
      maxPrimaryMailboxes: 10,
      maxConnectedAccounts: 15,
      maxTotalMailboxes: 25,
      storageLimitMb: 102400,
      features: {
        customDomains: true,
        externalImapSync: true,
        prioritySupport: true,
        auditExport: true,
        sso: false,
        apiAccess: true,
      },
      priceMonthlyCents: 1500000,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      isDefault: false,
    },
    {
      code: 'enterprise',
      name: 'Enterprise',
      description: 'Custom pricing. Unlimited / custom mailbox & user limits, dedicated deployment options, and priority SLA support.',
      maxUsers: 1000,
      maxPrimaryMailboxes: 1000,
      maxConnectedAccounts: 1000,
      maxTotalMailboxes: 2000,
      storageLimitMb: 1024000,
      features: {
        customDomains: true,
        externalImapSync: true,
        prioritySupport: true,
        auditExport: true,
        sso: true,
        apiAccess: true,
      },
      priceMonthlyCents: 0,
      currency: 'NGN',
      status: 'active',
      isPublic: true,
      isDefault: false,
    },
  ] as const;

  for (const planDef of CANONICAL_PLANS) {
    await db
      .insert(subscriptionPlans)
      .values(planDef)
      .onConflictDoUpdate({
        target: subscriptionPlans.code,
        set: {
          name: planDef.name,
          description: planDef.description,
          maxUsers: planDef.maxUsers,
          maxPrimaryMailboxes: planDef.maxPrimaryMailboxes,
          maxConnectedAccounts: planDef.maxConnectedAccounts,
          maxTotalMailboxes: planDef.maxTotalMailboxes,
          storageLimitMb: planDef.storageLimitMb,
          features: planDef.features,
          priceMonthlyCents: planDef.priceMonthlyCents,
          currency: planDef.currency,
          status: planDef.status,
          isPublic: planDef.isPublic,
          isDefault: planDef.isDefault,
          updatedAt: new Date(),
        },
      });
  }

  // Archive legacy business_starter placeholder if present so foreign keys remain intact
  await db
    .update(subscriptionPlans)
    .set({ status: 'archived', isPublic: false, updatedAt: new Date() })
    .where(eq(subscriptionPlans.code, 'business_starter'));

  // 4. Platform Settings
  for (const setting of DEFAULT_PLATFORM_SETTINGS) {
    await db
      .insert(platformSettings)
      .values({
        key: setting.key,
        value: setting.value,
        description: setting.description,
      })
      .onConflictDoNothing({ target: platformSettings.key });
  }

  // 5. Integration Credential Metadata (Fingerprints only — zero plaintext secrets stored)
  const inboundKeyId = getPlatformKeyId();
  await db
    .insert(integrationCredentials)
    .values({
      name: 'Customer Webmail Provisioning Key',
      keyId: inboundKeyId,
      direction: 'inbound',
      scopes: ['platform:health', 'tenants:provision', 'tenants:read', 'tenants:usage', 'licences:validate'],
      status: 'active',
      secretFingerprint: sha256Hex(getPlatformSigningSecret()).slice(0, 16),
    })
    .onConflictDoNothing({ target: integrationCredentials.keyId });

  const outboundKeyId = getClientKeyId();
  if (outboundKeyId !== inboundKeyId) {
    await db
      .insert(integrationCredentials)
      .values({
        name: 'Outbound Client Admin API Key',
        keyId: outboundKeyId,
        direction: 'outbound',
        scopes: ['client:health', 'client:tenants:read', 'client:tenants:status', 'client:subscriptions:write'],
        status: 'active',
        secretFingerprint: sha256Hex(getClientSigningSecret()).slice(0, 16),
      })
      .onConflictDoNothing({ target: integrationCredentials.keyId });
  }
}
