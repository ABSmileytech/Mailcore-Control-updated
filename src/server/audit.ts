import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditLogs, platformSettings } from '../db/schema.ts';

export interface AuditEntry {
  adminUserId?: number | null;
  adminEmail: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  ipAddress?: string | null;
  result?: 'success' | 'failure' | 'denied';
  details?: Record<string, unknown> | null;
}

export async function recordAuditLog(entry: AuditEntry): Promise<void> {
  try {
    await db.insert(auditLogs).values({
      adminUserId: entry.adminUserId ?? null,
      adminEmail: entry.adminEmail,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? null,
      ipAddress: entry.ipAddress ?? null,
      result: entry.result ?? 'success',
      details: entry.details ?? null,
    });
  } catch (error) {
    console.error('Failed to write immutable audit log:', error);
  }
}

export async function getSettingValue<T>(key: string, fallback: T): Promise<T> {
  try {
    const [row] = await db
      .select({ value: platformSettings.value })
      .from(platformSettings)
      .where(eq(platformSettings.key, key));
    if (!row || row.value === null || row.value === undefined) return fallback;
    return row.value as T;
  } catch (error) {
    console.error(`Failed to read setting ${key}:`, error);
    return fallback;
  }
}

export async function getAllSettingsMap(): Promise<Record<string, unknown>> {
  const rows = await db.select().from(platformSettings);
  const map: Record<string, unknown> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

export function extractClientIp(headers: Record<string, string | string[] | undefined>, remoteAddress?: string): string {
  const forwarded = headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].split(',')[0].trim();
  }
  return (remoteAddress || 'unknown').replace(/^::ffff:/, '');
}
