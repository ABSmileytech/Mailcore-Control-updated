import type { NextFunction, Request, Response } from 'express';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  adminPermissions,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUsers,
  apiNonces,
  apiRequestLogs,
  idempotencyKeys,
  integrationCredentials,
} from '../db/schema.ts';
import { extractClientIp, getSettingValue, recordAuditLog } from './audit.ts';
import {
  getPlatformKeyId,
  getPlatformSigningSecret,
  isIpAllowed,
  safeEqual,
  sha256Hex,
  verifyPlatformSignature,
} from './crypto.ts';
import {
  getInboundMailHarborPublicKeyPem,
  getJwtAudience,
  getJwtIssuer,
  verifyAsymmetricJwt,
} from './asymmetric-jwt.ts';
import { ensureBaseSeeded } from './seed.ts';

export interface AuthenticatedAdmin {
  id: number;
  email: string;
  fullName: string;
  roleCode: string;
  roleName: string;
  roleRank: number;
  permissions: string[];
  mfaEnabled: boolean;
  sessionId: number | null;
  authMethod: 'password' | 'firebase';
  ipAddress: string;
}

export interface AdminRequest extends Request {
  admin?: AuthenticatedAdmin;
  rawBody?: string;
}

export async function getPermissionsForRole(roleId: number): Promise<string[]> {
  const rows = await db
    .select({ code: adminPermissions.code })
    .from(adminRolePermissions)
    .innerJoin(adminPermissions, eq(adminRolePermissions.permissionId, adminPermissions.id))
    .where(eq(adminRolePermissions.roleId, roleId));
  return rows.map((r) => r.code);
}

export async function checkIpRestriction(req: Request): Promise<{ allowed: boolean; ip: string }> {
  const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
  const enabled = await getSettingValue<boolean>('ip_allowlist_enabled', false);
  if (!enabled) return { allowed: true, ip };
  const allowlist = await getSettingValue<string[]>('ip_allowlist_cidrs', []);
  if (!Array.isArray(allowlist) || allowlist.length === 0) return { allowed: true, ip };
  return { allowed: isIpAllowed(ip, allowlist), ip };
}

export const requireAdminAuth = async (req: AdminRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    await ensureBaseSeeded();
    const ipCheck = await checkIpRestriction(req);
    if (!ipCheck.allowed) {
      await recordAuditLog({
        adminEmail: 'unknown',
        action: 'admin.ip_blocked',
        targetType: 'auth',
        ipAddress: ipCheck.ip,
        result: 'denied',
      });
      res.status(403).json({ error: 'Access denied from this IP address.' });
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'Empty authentication token.' });
      return;
    }

    // 1. Check independent opaque admin session token first
    const tokenHash = sha256Hex(token);
    const [sessionRow] = await db
      .select({
        sessionId: adminSessions.id,
        adminUserId: adminSessions.adminUserId,
        authMethod: adminSessions.authMethod,
        mfaVerified: adminSessions.mfaVerified,
        expiresAt: adminSessions.expiresAt,
      })
      .from(adminSessions)
      .where(
        and(
          eq(adminSessions.tokenHash, tokenHash),
          isNull(adminSessions.revokedAt),
          gt(adminSessions.expiresAt, new Date()),
        ),
      );

    if (sessionRow) {
      const [userRow] = await db
        .select({
          id: adminUsers.id,
          email: adminUsers.email,
          fullName: adminUsers.fullName,
          status: adminUsers.status,
          mfaEnabled: adminUsers.mfaEnabled,
          roleId: adminUsers.roleId,
          roleCode: adminRoles.code,
          roleName: adminRoles.name,
          roleRank: adminRoles.rank,
        })
        .from(adminUsers)
        .innerJoin(adminRoles, eq(adminUsers.roleId, adminRoles.id))
        .where(eq(adminUsers.id, sessionRow.adminUserId));

      if (!userRow || userRow.status !== 'active') {
        res.status(403).json({ error: 'Administrator account is inactive or locked.' });
        return;
      }

      if (userRow.mfaEnabled && !sessionRow.mfaVerified) {
        res.status(401).json({ error: 'Multi-factor authentication verification required.' });
        return;
      }

      const permissions = await getPermissionsForRole(userRow.roleId);
      req.admin = {
        id: userRow.id,
        email: userRow.email,
        fullName: userRow.fullName,
        roleCode: userRow.roleCode,
        roleName: userRow.roleName,
        roleRank: userRow.roleRank,
        permissions,
        mfaEnabled: userRow.mfaEnabled,
        sessionId: sessionRow.sessionId,
        authMethod: sessionRow.authMethod === 'firebase' ? 'firebase' : 'password',
        ipAddress: ipCheck.ip,
      };
      next();
      return;
    }

    res.status(401).json({ error: 'Invalid or expired session token.' });
    return;
  } catch (error) {
    console.error('Auth middleware error:', error);
    res.status(500).json({ error: 'Authentication verification failed.' });
  }
};

export function requirePermission(permissionCode: string) {
  return async (req: AdminRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.admin) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (req.admin.roleCode === 'super_admin' || req.admin.permissions.includes(permissionCode)) {
      next();
      return;
    }
    await recordAuditLog({
      adminUserId: req.admin.id,
      adminEmail: req.admin.email,
      action: 'rbac.permission_denied',
      targetType: 'permission',
      targetId: permissionCode,
      ipAddress: req.admin.ipAddress,
      result: 'denied',
      details: { path: req.originalUrl, method: req.method, role: req.admin.roleCode },
    });
    res.status(403).json({ error: `Permission denied: requires ${permissionCode}.` });
  };
}

// Versioned Inbound Platform API Authentication:
// Accepts asymmetric Bearer JWT (EdDSA / RS256 / ES256 with jti replay check) OR HMAC-SHA256 signature headers
export const requirePlatformSignature = async (req: AdminRequest, res: Response, next: NextFunction): Promise<void> => {
  const startedAt = Date.now();
  try {
    await ensureBaseSeeded();
    const idempotencyKey = String(req.headers['x-idempotency-key'] || '').trim();
    const rawBody = req.rawBody ?? '';
    const authHeader = String(req.headers.authorization || '').trim();

    let authenticatedKeyId = '';
    let replayId = '';

    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const inboundPubKey = getInboundMailHarborPublicKeyPem();
      if (!inboundPubKey) {
        await logInbound(req, 401, startedAt, null, idempotencyKey || null, 'MAILHARBOR_PUBLIC_KEY_PEM not configured');
        res.status(401).json({ error: 'Inbound asymmetric public key (MAILHARBOR_PUBLIC_KEY_PEM) is not configured.' });
        return;
      }

      const verified = verifyAsymmetricJwt(token, {
        publicKeyPem: inboundPubKey,
        expectedIssuer: process.env['MAILHARBOR_JWT_ISSUER']?.trim() || getJwtAudience(),
        expectedAudience: process.env['MAILHARBOR_JWT_AUDIENCE']?.trim() || getJwtIssuer(),
      });

      if (!verified.valid || !verified.payload) {
        await logInbound(req, 401, startedAt, null, idempotencyKey || null, verified.reason || 'Invalid Bearer JWT');
        res.status(401).json({ error: verified.reason || 'Invalid asymmetric Bearer JWT.' });
        return;
      }

      if (verified.payload.bodyHash && verified.payload.bodyHash !== sha256Hex(rawBody)) {
        await logInbound(req, 401, startedAt, verified.payload.sub || null, idempotencyKey || null, 'JWT bodyHash mismatch');
        res.status(401).json({ error: 'Request body hash does not match signed JWT claim.' });
        return;
      }

      authenticatedKeyId = String(verified.header?.['kid'] || verified.payload.sub || 'mailharbor_jwt');
      replayId = verified.payload.jti;
    } else {
      const keyId = String(req.headers['x-platform-key-id'] || '').trim();
      const timestamp = String(req.headers['x-platform-timestamp'] || '').trim();
      const nonce = String(req.headers['x-platform-nonce'] || '').trim();
      const signature = String(req.headers['x-platform-signature'] || '').trim();

      if (!keyId || !timestamp || !nonce || !signature) {
        await logInbound(req, 401, startedAt, keyId || null, idempotencyKey || null, 'Missing signing headers or Bearer JWT');
        res.status(401).json({ error: 'Missing required platform authentication headers (Bearer JWT or HMAC headers).' });
        return;
      }

      const expectedKeyId = getPlatformKeyId();
      if (!safeEqual(keyId, expectedKeyId)) {
        await logInbound(req, 401, startedAt, keyId, idempotencyKey || null, 'Unknown API key ID');
        res.status(401).json({ error: 'Invalid API key ID.' });
        return;
      }

      const [cred] = await db
        .select()
        .from(integrationCredentials)
        .where(eq(integrationCredentials.keyId, keyId));
      if (cred && cred.status === 'revoked') {
        await logInbound(req, 401, startedAt, keyId, idempotencyKey || null, 'Revoked API key');
        res.status(401).json({ error: 'API key has been revoked.' });
        return;
      }

      const check = verifyPlatformSignature(
        { method: req.method, path: req.originalUrl.split('?')[0], timestamp, nonce, rawBody },
        signature,
        getPlatformSigningSecret(),
        300,
      );
      if (!check.valid) {
        await logInbound(req, 401, startedAt, keyId, idempotencyKey || null, check.reason || 'Invalid signature');
        res.status(401).json({ error: check.reason || 'Invalid request signature.' });
        return;
      }

      authenticatedKeyId = keyId;
      replayId = nonce;
    }

    // Replay protection check (nonce or JWT jti stored atomically in api_nonces)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const insertedNonce = await db
      .insert(apiNonces)
      .values({ nonce: replayId, keyId: authenticatedKeyId, expiresAt })
      .onConflictDoNothing({ target: apiNonces.nonce })
      .returning();

    if (insertedNonce.length === 0) {
      await logInbound(req, 409, startedAt, authenticatedKeyId, idempotencyKey || null, 'Replay detected: jti/nonce already used');
      res.status(409).json({ error: 'Replay detected: token jti or nonce has already been used.' });
      return;
    }

    // Update credential lastUsedAt metadata if matched
    const [cred] = await db
      .select()
      .from(integrationCredentials)
      .where(eq(integrationCredentials.keyId, authenticatedKeyId));
    if (cred) {
      await db
        .update(integrationCredentials)
        .set({ lastUsedAt: new Date() })
        .where(eq(integrationCredentials.id, cred.id));
    }

    // Optional Idempotency-Key cache replay for mutating endpoints
    if (idempotencyKey && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
      const [cached] = await db
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, idempotencyKey));
      if (cached) {
        const reqHash = sha256Hex(rawBody);
        if (cached.requestHash !== reqHash) {
          await logInbound(req, 409, startedAt, authenticatedKeyId, idempotencyKey, 'Idempotency key payload mismatch');
          res.status(409).json({ error: 'Idempotency key reused with different request payload.' });
          return;
        }
        await logInbound(req, cached.responseStatus, startedAt, authenticatedKeyId, idempotencyKey, null);
        res.setHeader('X-Idempotent-Replay', 'true');
        res.status(cached.responseStatus).json(cached.responseBody);
        return;
      }
    }

    next();
  } catch (error) {
    console.error('Platform authentication verification failed:', error);
    res.status(500).json({ error: 'Platform request verification failed.' });
  }
};

async function logInbound(
  req: Request,
  statusCode: number,
  startedAt: number,
  keyId: string | null,
  idempotencyKey: string | null,
  errorMessage: string | null,
) {
  try {
    await db.insert(apiRequestLogs).values({
      direction: 'inbound',
      method: req.method,
      endpoint: req.originalUrl.split('?')[0],
      tenantId: req.params?.['tenantId'] || null,
      statusCode,
      latencyMs: Date.now() - startedAt,
      idempotencyKey,
      keyId,
      errorMessage,
    });
  } catch (err) {
    console.error('Failed to log inbound API request:', err);
  }
}

export async function saveIdempotencyResponse(
  key: string | undefined,
  endpoint: string,
  method: string,
  rawBody: string,
  responseStatus: number,
  responseBody: unknown,
) {
  if (!key || !key.trim()) return;
  try {
    await db
      .insert(idempotencyKeys)
      .values({
        key: key.trim(),
        endpoint,
        method,
        requestHash: sha256Hex(rawBody),
        responseStatus,
        responseBody,
      })
      .onConflictDoNothing({ target: idempotencyKeys.key });
  } catch (err) {
    console.error('Failed to persist idempotency response:', err);
  }
}
