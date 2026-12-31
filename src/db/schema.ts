import {
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// 1. RBAC: Roles, Permissions & Mappings
export const adminRoles = pgTable('admin_roles', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(), // super_admin, platform_admin, support_admin, read_only_admin
  name: text('name').notNull(),
  description: text('description').notNull(),
  rank: integer('rank').notNull().default(10),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const adminPermissions = pgTable('admin_permissions', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  category: text('category').notNull(),
  description: text('description').notNull(),
});

export const adminRolePermissions = pgTable(
  'admin_role_permissions',
  {
    roleId: integer('role_id')
      .notNull()
      .references(() => adminRoles.id, { onDelete: 'cascade' }),
    permissionId: integer('permission_id')
      .notNull()
      .references(() => adminPermissions.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.roleId, table.permissionId] })],
);

// 2. Independent Admin Users, Sessions, Recovery & Login Attempts
export const adminUsers = pgTable('admin_users', {
  id: serial('id').primaryKey(),
  firebaseUid: text('firebase_uid').unique(),
  email: text('email').notNull().unique(),
  fullName: text('full_name').notNull(),
  passwordHash: text('password_hash'),
  roleId: integer('role_id')
    .notNull()
    .references(() => adminRoles.id),
  status: text('status').notNull().default('active'), // active | disabled | locked
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  mfaSecretEncrypted: text('mfa_secret_encrypted'),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until'),
  lastLoginAt: timestamp('last_login_at'),
  lastLoginIp: text('last_login_ip'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const adminSessions = pgTable('admin_sessions', {
  id: serial('id').primaryKey(),
  adminUserId: integer('admin_user_id')
    .notNull()
    .references(() => adminUsers.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  authMethod: text('auth_method').notNull().default('password'), // password | firebase
  mfaVerified: boolean('mfa_verified').notNull().default(false),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: serial('id').primaryKey(),
  adminUserId: integer('admin_user_id')
    .notNull()
    .references(() => adminUsers.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const loginAttempts = pgTable('login_attempts', {
  id: serial('id').primaryKey(),
  email: text('email').notNull(),
  ipAddress: text('ip_address'),
  success: boolean('success').notNull(),
  reason: text('reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 3. Subscription Plans (Centralized Entitlement Definitions)
export interface PlanFeatures {
  customDomains: boolean;
  externalImapSync: boolean;
  prioritySupport: boolean;
  auditExport: boolean;
  sso: boolean;
  apiAccess: boolean;
}

export const subscriptionPlans = pgTable('subscription_plans', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  maxUsers: integer('max_users').notNull().default(1),
  maxPrimaryMailboxes: integer('max_primary_mailboxes').notNull().default(1),
  maxConnectedAccounts: integer('max_connected_accounts').notNull().default(3),
  maxTotalMailboxes: integer('max_total_mailboxes').notNull().default(4),
  storageLimitMb: integer('storage_limit_mb').notNull().default(5120),
  features: jsonb('features').$type<PlanFeatures>().notNull(),
  priceMonthlyCents: integer('price_monthly_cents').notNull().default(0),
  currency: text('currency').notNull().default('USD'),
  status: text('status').notNull().default('active'), // active | draft | archived
  isPublic: boolean('is_public').notNull().default(true),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 4. Tenant Registry (Zero email contents or mailbox passwords stored)
export const tenants = pgTable('tenants', {
  id: serial('id').primaryKey(),
  tenantId: text('tenant_id').notNull().unique(),
  organizationName: text('organization_name').notNull(),
  primaryDomain: text('primary_domain').notNull(),
  contactEmail: text('contact_email').notNull(),
  status: text('status').notNull().default('active'), // active | suspended | grace_period | pending
  source: text('source').notNull().default('admin_console'), // client_api | admin_console
  userCount: integer('user_count').notNull().default(1),
  primaryMailboxCount: integer('primary_mailbox_count').notNull().default(1),
  connectedMailboxCount: integer('connected_mailbox_count').notNull().default(0),
  storageUsedMb: integer('storage_used_mb').notNull().default(0),
  registeredAt: timestamp('registered_at').defaultNow().notNull(),
  lastSyncedAt: timestamp('last_synced_at'),
  suspensionReason: text('suspension_reason'),
  suspendedAt: timestamp('suspended_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 5. Tenant Subscriptions
export const tenantSubscriptions = pgTable('tenant_subscriptions', {
  id: serial('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .unique()
    .references(() => tenants.tenantId, { onDelete: 'cascade' }),
  planId: integer('plan_id')
    .notNull()
    .references(() => subscriptionPlans.id),
  status: text('status').notNull().default('active'), // active | grace_period | suspended | cancelled
  startsAt: timestamp('starts_at').defaultNow().notNull(),
  endsAt: timestamp('ends_at'),
  autoRenew: boolean('auto_renew').notNull().default(true),
  customMaxUsers: integer('custom_max_users'),
  customMaxConnectedAccounts: integer('custom_max_connected_accounts'),
  customMaxTotalMailboxes: integer('custom_max_total_mailboxes'),
  customStorageLimitMb: integer('custom_storage_limit_mb'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 6. Platform Licences
export const licences = pgTable('licences', {
  id: serial('id').primaryKey(),
  licenceKey: text('licence_key').notNull().unique(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.tenantId, { onDelete: 'cascade' }),
  planId: integer('plan_id')
    .notNull()
    .references(() => subscriptionPlans.id),
  status: text('status').notNull().default('active'), // active | expired | suspended | revoked
  issuedAt: timestamp('issued_at').defaultNow().notNull(),
  expiresAt: timestamp('expires_at'),
  renewedAt: timestamp('renewed_at'),
  signature: text('signature').notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 7. Signed Centralized Entitlements
export const entitlements = pgTable('entitlements', {
  id: serial('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.tenantId, { onDelete: 'cascade' }),
  licenceKey: text('licence_key').notNull(),
  planCode: text('plan_code').notNull(),
  maxUsers: integer('max_users').notNull(),
  maxPrimaryMailboxes: integer('max_primary_mailboxes').notNull(),
  maxConnectedAccounts: integer('max_connected_accounts').notNull(),
  maxTotalMailboxes: integer('max_total_mailboxes').notNull(),
  storageLimitMb: integer('storage_limit_mb').notNull(),
  features: jsonb('features').$type<PlanFeatures>().notNull(),
  status: text('status').notNull().default('active'),
  version: integer('version').notNull().default(1),
  signature: text('signature').notNull(),
  issuedAt: timestamp('issued_at').defaultNow().notNull(),
  expiresAt: timestamp('expires_at'),
  syncedToClientAt: timestamp('synced_to_client_at'),
});

// 8. Integration Credentials Metadata (NO plaintext secrets stored)
export const integrationCredentials = pgTable('integration_credentials', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  keyId: text('key_id').notNull().unique(),
  direction: text('direction').notNull().default('inbound'), // inbound | outbound
  scopes: jsonb('scopes').$type<string[]>().notNull(),
  status: text('status').notNull().default('active'), // active | rotated | revoked
  secretFingerprint: text('secret_fingerprint').notNull(),
  lastUsedAt: timestamp('last_used_at'),
  createdByAdminId: integer('created_by_admin_id').references(() => adminUsers.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  revokedAt: timestamp('revoked_at'),
});

// 9. Replay Protection Nonces & Idempotency Cache
export const apiNonces = pgTable('api_nonces', {
  nonce: text('nonce').primaryKey(),
  keyId: text('key_id').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').primaryKey(),
  endpoint: text('endpoint').notNull(),
  method: text('method').notNull(),
  requestHash: text('request_hash').notNull(),
  responseStatus: integer('response_status').notNull(),
  responseBody: jsonb('response_body').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 10. API Request Logs
export const apiRequestLogs = pgTable('api_request_logs', {
  id: serial('id').primaryKey(),
  direction: text('direction').notNull(), // inbound | outbound
  method: text('method').notNull(),
  endpoint: text('endpoint').notNull(),
  tenantId: text('tenant_id'),
  statusCode: integer('status_code').notNull(),
  latencyMs: integer('latency_ms').notNull().default(0),
  idempotencyKey: text('idempotency_key'),
  keyId: text('key_id'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 11. Synchronisation Queue
export const syncQueue = pgTable('sync_queue', {
  id: serial('id').primaryKey(),
  eventType: text('event_type').notNull(), // tenant.status_updated | subscription.updated | entitlement.issued | tenant.health_sync
  tenantId: text('tenant_id'),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('pending'), // pending | processing | succeeded | failed
  attemptCount: integer('attempt_count').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextRetryAt: timestamp('next_retry_at').defaultNow().notNull(),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 12. Append-Only Immutable Audit Logs
export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  adminUserId: integer('admin_user_id').references(() => adminUsers.id),
  adminEmail: text('admin_email').notNull(),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  ipAddress: text('ip_address'),
  result: text('result').notNull().default('success'), // success | failure | denied
  details: jsonb('details'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 13. Platform Settings
export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  description: text('description').notNull(),
  updatedByAdminId: integer('updated_by_admin_id').references(() => adminUsers.id),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});
