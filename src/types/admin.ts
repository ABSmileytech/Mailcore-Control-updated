export interface AdminUser {
  id: number;
  email: string;
  fullName: string;
  roleCode: string;
  roleName: string;
  roleRank: number;
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  permissions: string[];
}

export interface PlanFeatures {
  customDomains: boolean;
  externalImapSync: boolean;
  prioritySupport: boolean;
  auditExport: boolean;
  sso: boolean;
  apiAccess: boolean;
}

export interface SubscriptionPlan {
  id: number;
  code: string;
  name: string;
  description: string;
  maxUsers: number;
  maxPrimaryMailboxes: number;
  maxConnectedAccounts: number;
  maxTotalMailboxes: number;
  storageLimitMb: number;
  features: PlanFeatures;
  priceMonthlyCents: number;
  currency: string;
  status: 'active' | 'draft' | 'archived';
  isPublic: boolean;
  isDefault: boolean;
  subscriberCount?: number;
}

export interface TenantRow {
  id: number;
  tenantId: string;
  organizationName: string;
  primaryDomain: string;
  contactEmail: string;
  status: 'active' | 'suspended' | 'grace_period' | 'pending';
  source: 'client_api' | 'admin_console';
  userCount: number;
  primaryMailboxCount: number;
  connectedMailboxCount: number;
  storageUsedMb: number;
  registeredAt: string;
  lastSyncedAt: string | null;
  suspensionReason: string | null;
  suspendedAt: string | null;
  subscriptionStatus?: string;
  planId?: number | null;
  planCode?: string;
  planName?: string;
  maxUsers?: number;
  maxConnectedAccounts?: number;
  maxTotalMailboxes?: number;
  storageLimitMb?: number;
  licenceKey?: string | null;
  licenceStatus?: string | null;
}

export interface LicenceRow {
  id: number;
  licenceKey: string;
  tenantId: string;
  organizationName?: string;
  planId: number;
  planName?: string;
  planCode?: string;
  status: 'active' | 'expired' | 'suspended' | 'revoked';
  issuedAt: string;
  expiresAt: string | null;
  renewedAt: string | null;
  signature: string;
  notes: string | null;
  syncedToClientAt?: string | null;
  entitlementVersion?: number | null;
}

export interface AuditLogRow {
  id: number;
  adminUserId: number | null;
  adminEmail: string;
  action: string;
  targetType: string;
  targetId: string | null;
  ipAddress: string | null;
  result: 'success' | 'failure' | 'denied';
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface DashboardPayload {
  summary: {
    totalTenants: number;
    activeTenants: number;
    suspendedTenants: number;
    gracePeriodTenants: number;
    totalUsers: number;
    totalPrimaryMailboxes: number;
    totalConnectedMailboxes: number;
    totalMailboxes: number;
    activeSubscriptions: number;
    freeTierSubscriptions: number;
    activeLicences: number;
    localSourceCount: number;
    clientApiSourceCount: number;
  };
  integrationHealth: {
    clientApiConfigured: boolean;
    clientApiBaseUrl: string | null;
    lastSuccessfulSync: string | null;
    failedApiRequests: number;
    pendingQueueCount: number;
    failedQueueCount: number;
    totalLoggedRequests: number;
  };
  charts: {
    registrationsByDay: Array<{ date: string; registered: number; mailboxes: number }>;
    statusBreakdown: Array<{ name: string; value: number; color: string }>;
    mailboxBreakdown: Array<{ name: string; value: number }>;
  };
  recentTenants: TenantRow[];
  recentActivities: AuditLogRow[];
}

export type NavSection =
  | 'overview'
  | 'tenants'
  | 'plans'
  | 'licences'
  | 'administrators'
  | 'integrations'
  | 'audit'
  | 'settings';
