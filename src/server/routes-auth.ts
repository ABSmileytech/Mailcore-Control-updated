import { Router } from 'express';
import crypto from 'node:crypto';
import { and, count, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { classifyDbError, db } from '../db/index.ts';
import {
  adminRoles,
  adminSessions,
  adminUsers,
  loginAttempts,
  passwordResetTokens,
} from '../db/schema.ts';
import { extractClientIp, getSettingValue, recordAuditLog } from './audit.ts';
import {
  getPermissionsForRole,
  requireAdminAuth,
  type AdminRequest,
} from './auth-middleware.ts';
import {
  buildOtpauthUri,
  decryptSecret,
  encryptSecret,
  generateOpaqueToken,
  generateTotpSecret,
  hashPassword,
  safeEqual,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from './crypto.ts';
import { ensureBaseSeeded } from './seed.ts';

export const authRouter = Router();

const bootstrapSchema = z.object({
  email: z.string().email().max(200),
  fullName: z.string().min(2).max(120),
  password: z.string().min(10).max(128),
  passcode: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(128),
});

const mfaVerifySchema = z.object({
  challengeToken: z.string().min(16),
  code: z.string().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code'),
});

const resetRequestSchema = z.object({
  email: z.string().email().max(200),
});

const resetConfirmSchema = z.object({
  token: z.string().min(16),
  newPassword: z.string().min(10).max(128),
});

const totpCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code'),
});

async function createSession(params: {
  adminUserId: number;
  authMethod: 'password' | 'firebase';
  mfaVerified: boolean;
  ipAddress: string;
  userAgent: string;
  ttlMinutes?: number;
}) {
  const defaultTimeout = await getSettingValue<number>('session_timeout_minutes', 60);
  const ttl = params.ttlMinutes ?? Math.min(Math.max(Number(defaultTimeout) || 60, 5), 1440);
  const token = generateOpaqueToken(32);
  const expiresAt = new Date(Date.now() + ttl * 60 * 1000);
  const [session] = await db
    .insert(adminSessions)
    .values({
      adminUserId: params.adminUserId,
      tokenHash: sha256Hex(token),
      authMethod: params.authMethod,
      mfaVerified: params.mfaVerified,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent.slice(0, 300),
      expiresAt,
    })
    .returning();
  return { token, session, expiresAt };
}

async function buildAdminPayload(userId: number) {
  const [row] = await db
    .select({
      id: adminUsers.id,
      email: adminUsers.email,
      fullName: adminUsers.fullName,
      status: adminUsers.status,
      mfaEnabled: adminUsers.mfaEnabled,
      lastLoginAt: adminUsers.lastLoginAt,
      roleId: adminUsers.roleId,
      roleCode: adminRoles.code,
      roleName: adminRoles.name,
      roleRank: adminRoles.rank,
    })
    .from(adminUsers)
    .innerJoin(adminRoles, eq(adminUsers.roleId, adminRoles.id))
    .where(eq(adminUsers.id, userId));
  if (!row) return null;
  const permissions = await getPermissionsForRole(row.roleId);
  return {
    id: row.id,
    email: row.email,
    fullName: row.fullName,
    roleCode: row.roleCode,
    roleName: row.roleName,
    roleRank: row.roleRank,
    mfaEnabled: row.mfaEnabled,
    lastLoginAt: row.lastLoginAt,
    permissions,
  };
}

authRouter.get('/status', async (_req, res) => {
  try {
    await ensureBaseSeeded();
    const [{ total }] = await db.select({ total: count() }).from(adminUsers);
    const hasBootstrapPasscode = Boolean(process.env['ADMIN_BOOTSTRAP_PASSCODE']?.trim());
    res.json({
      initialized: total > 0,
      needsBootstrap: total === 0,
      requiresBootstrapPasscode: hasBootstrapPasscode,
      googleAuthEnabled: false,
      passwordAuthEnabled: true,
    });
  } catch (error) {
    console.error('Auth status check failed:', error);
    res.status(500).json({ error: classifyDbError(error) || 'Unable to verify authentication status.' });
  }
});

authRouter.post('/bootstrap', async (req, res) => {
  try {
    await ensureBaseSeeded();
    const parsed = bootstrapSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid setup data.' });
      return;
    }

    const [{ total }] = await db.select({ total: count() }).from(adminUsers);
    const configuredPasscode = process.env['ADMIN_BOOTSTRAP_PASSCODE']?.trim();

    if (total > 0) {
      res.status(409).json({ error: 'Initial Super Administrator has already been claimed.' });
      return;
    }

    if (configuredPasscode) {
      if (!parsed.data.passcode || !safeEqual(parsed.data.passcode, configuredPasscode)) {
        res.status(403).json({ error: 'Invalid bootstrap passcode.' });
        return;
      }
    }

    const [superRole] = await db.select().from(adminRoles).where(eq(adminRoles.code, 'super_admin'));
    if (!superRole) {
      res.status(500).json({ error: 'Super Administrator role is missing.' });
      return;
    }

    const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
    const passwordHash = await hashPassword(parsed.data.password);
    const email = parsed.data.email.toLowerCase().trim();

    const [created] = await db
      .insert(adminUsers)
      .values({
        email,
        fullName: parsed.data.fullName.trim(),
        passwordHash,
        roleId: superRole.id,
        status: 'active',
        mfaEnabled: false,
        lastLoginAt: new Date(),
        lastLoginIp: ip,
      })
      .returning();

    const { token, expiresAt } = await createSession({
      adminUserId: created.id,
      authMethod: 'password',
      mfaVerified: true,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
    });

    await recordAuditLog({
      adminUserId: created.id,
      adminEmail: email,
      action: 'admin.bootstrap_claimed',
      targetType: 'admin_user',
      targetId: String(created.id),
      ipAddress: ip,
      result: 'success',
    });

    const admin = await buildAdminPayload(created.id);
    res.status(201).json({ token, expiresAt, admin });
  } catch (error) {
    console.error('Bootstrap error:', error);
    res.status(500).json({ error: classifyDbError(error) || 'Failed to claim initial Super Administrator account.' });
  }
});

authRouter.post('/login', async (req, res) => {
  const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
  try {
    await ensureBaseSeeded();
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter a valid email address and password.' });
      return;
    }

    const email = parsed.data.email.toLowerCase().trim();
    const maxAttempts = await getSettingValue<number>('max_failed_login_attempts', 5);
    const lockoutMinutes = await getSettingValue<number>('lockout_minutes', 15);

    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.email, email));
    if (!user || !user.passwordHash) {
      await db.insert(loginAttempts).values({ email, ipAddress: ip, success: false, reason: 'invalid_credentials' });
      await recordAuditLog({
        adminEmail: email,
        action: 'admin.login_failed',
        targetType: 'auth',
        ipAddress: ip,
        result: 'failure',
        details: { reason: 'unknown_or_sso_only' },
      });
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (user.status === 'disabled') {
      await db.insert(loginAttempts).values({ email, ipAddress: ip, success: false, reason: 'account_disabled' });
      res.status(403).json({ error: 'This administrator account has been disabled.' });
      return;
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await db.insert(loginAttempts).values({ email, ipAddress: ip, success: false, reason: 'account_locked' });
      res.status(423).json({ error: 'Account temporarily locked due to repeated failed attempts. Try again later.' });
      return;
    }

    const passwordValid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!passwordValid) {
      const nextAttempts = user.failedLoginAttempts + 1;
      const shouldLock = nextAttempts >= maxAttempts;
      await db
        .update(adminUsers)
        .set({
          failedLoginAttempts: nextAttempts,
          lockedUntil: shouldLock ? new Date(Date.now() + lockoutMinutes * 60 * 1000) : null,
          updatedAt: new Date(),
        })
        .where(eq(adminUsers.id, user.id));

      await db.insert(loginAttempts).values({
        email,
        ipAddress: ip,
        success: false,
        reason: shouldLock ? 'locked_out' : 'wrong_password',
      });
      await recordAuditLog({
        adminUserId: user.id,
        adminEmail: email,
        action: shouldLock ? 'admin.account_locked' : 'admin.login_failed',
        targetType: 'admin_user',
        targetId: String(user.id),
        ipAddress: ip,
        result: 'failure',
        details: { attempts: nextAttempts },
      });
      res.status(shouldLock ? 423 : 401).json({
        error: shouldLock
          ? `Account locked for ${lockoutMinutes} minutes due to repeated failed sign-ins.`
          : 'Invalid email or password.',
      });
      return;
    }

    // Password valid — reset failure counter
    await db
      .update(adminUsers)
      .set({ failedLoginAttempts: 0, lockedUntil: null, updatedAt: new Date() })
      .where(eq(adminUsers.id, user.id));

    if (user.mfaEnabled && user.mfaSecretEncrypted) {
      const { token: challengeToken, expiresAt } = await createSession({
        adminUserId: user.id,
        authMethod: 'password',
        mfaVerified: false,
        ipAddress: ip,
        userAgent: String(req.headers['user-agent'] || ''),
        ttlMinutes: 10,
      });
      res.json({ mfaRequired: true, challengeToken, expiresAt });
      return;
    }

    await db
      .update(adminUsers)
      .set({ lastLoginAt: new Date(), lastLoginIp: ip })
      .where(eq(adminUsers.id, user.id));

    const { token, expiresAt } = await createSession({
      adminUserId: user.id,
      authMethod: 'password',
      mfaVerified: true,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
    });

    await db.insert(loginAttempts).values({ email, ipAddress: ip, success: true, reason: 'password_verified' });
    await recordAuditLog({
      adminUserId: user.id,
      adminEmail: email,
      action: 'admin.login_succeeded',
      targetType: 'admin_user',
      targetId: String(user.id),
      ipAddress: ip,
      result: 'success',
      details: { method: 'password' },
    });

    const admin = await buildAdminPayload(user.id);
    res.json({ mfaRequired: false, token, expiresAt, admin });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: classifyDbError(error) || 'Unable to complete sign-in.' });
  }
});

authRouter.post('/login/mfa', async (req, res) => {
  const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
  try {
    const parsed = mfaVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid verification code.' });
      return;
    }

    const tokenHash = sha256Hex(parsed.data.challengeToken);
    const [sessionRow] = await db
      .select()
      .from(adminSessions)
      .where(
        and(
          eq(adminSessions.tokenHash, tokenHash),
          isNull(adminSessions.revokedAt),
          gt(adminSessions.expiresAt, new Date()),
        ),
      );

    if (!sessionRow) {
      res.status(401).json({ error: 'MFA challenge expired. Please sign in again.' });
      return;
    }

    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.id, sessionRow.adminUserId));
    if (!user || !user.mfaSecretEncrypted || user.status !== 'active') {
      res.status(403).json({ error: 'Account unavailable for MFA verification.' });
      return;
    }

    const secret = decryptSecret(user.mfaSecretEncrypted);
    const valid = verifyTotpCode(secret, parsed.data.code);
    if (!valid) {
      await recordAuditLog({
        adminUserId: user.id,
        adminEmail: user.email,
        action: 'admin.mfa_failed',
        targetType: 'admin_user',
        targetId: String(user.id),
        ipAddress: ip,
        result: 'failure',
      });
      res.status(401).json({ error: 'Invalid authenticator code.' });
      return;
    }

    // Revoke short-lived challenge token and issue full verified session
    await db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(eq(adminSessions.id, sessionRow.id));

    const { token, expiresAt } = await createSession({
      adminUserId: user.id,
      authMethod: 'password',
      mfaVerified: true,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
    });

    await db
      .update(adminUsers)
      .set({ lastLoginAt: new Date(), lastLoginIp: ip })
      .where(eq(adminUsers.id, user.id));

    await recordAuditLog({
      adminUserId: user.id,
      adminEmail: user.email,
      action: 'admin.login_succeeded',
      targetType: 'admin_user',
      targetId: String(user.id),
      ipAddress: ip,
      result: 'success',
      details: { method: 'password+totp' },
    });

    const admin = await buildAdminPayload(user.id);
    res.json({ token, expiresAt, admin });
  } catch (error) {
    console.error('MFA verify error:', error);
    res.status(500).json({ error: 'MFA verification failed.' });
  }
});

authRouter.post('/login/firebase', (_req, res) => {
  res.status(410).json({ error: 'Google Admin SSO has been disabled.' });
});

authRouter.get('/me', requireAdminAuth, async (req: AdminRequest, res) => {
  try {
    const admin = await buildAdminPayload(req.admin!.id);
    res.json({ admin, authMethod: req.admin!.authMethod });
  } catch (error) {
    console.error('Fetch current admin failed:', error);
    res.status(500).json({ error: 'Unable to load administrator profile.' });
  }
});

authRouter.post('/logout', requireAdminAuth, async (req: AdminRequest, res) => {
  try {
    if (req.admin?.sessionId) {
      await db
        .update(adminSessions)
        .set({ revokedAt: new Date() })
        .where(eq(adminSessions.id, req.admin.sessionId));
    }
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.logout',
      targetType: 'admin_session',
      targetId: req.admin!.sessionId ? String(req.admin!.sessionId) : null,
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ ok: true });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Failed to revoke session.' });
  }
});

// TOTP MFA Setup / Enable / Disable
authRouter.post('/mfa/setup', requireAdminAuth, async (req: AdminRequest, res) => {
  try {
    const secret = generateTotpSecret();
    const otpauthUri = buildOtpauthUri(secret, req.admin!.email, 'Mailcore Control');
    await db
      .update(adminUsers)
      .set({ mfaSecretEncrypted: encryptSecret(secret), updatedAt: new Date() })
      .where(eq(adminUsers.id, req.admin!.id));
    res.json({ secret, otpauthUri });
  } catch (error) {
    console.error('MFA setup error:', error);
    res.status(500).json({ error: 'Unable to initiate MFA setup.' });
  }
});

authRouter.post('/mfa/enable', requireAdminAuth, async (req: AdminRequest, res) => {
  try {
    const parsed = totpCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Enter a 6-digit code.' });
      return;
    }
    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.id, req.admin!.id));
    if (!user || !user.mfaSecretEncrypted) {
      res.status(400).json({ error: 'Start MFA setup before verifying.' });
      return;
    }
    const secret = decryptSecret(user.mfaSecretEncrypted);
    if (!verifyTotpCode(secret, parsed.data.code)) {
      res.status(400).json({ error: 'Verification code does not match. Check your authenticator clock.' });
      return;
    }
    await db
      .update(adminUsers)
      .set({ mfaEnabled: true, updatedAt: new Date() })
      .where(eq(adminUsers.id, req.admin!.id));
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.mfa_enabled',
      targetType: 'admin_user',
      targetId: String(req.admin!.id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ mfaEnabled: true });
  } catch (error) {
    console.error('MFA enable error:', error);
    res.status(500).json({ error: 'Unable to enable MFA.' });
  }
});

authRouter.post('/mfa/disable', requireAdminAuth, async (req: AdminRequest, res) => {
  try {
    const parsed = totpCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter your current 6-digit authenticator code.' });
      return;
    }
    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.id, req.admin!.id));
    if (!user || !user.mfaSecretEncrypted) {
      res.status(400).json({ error: 'MFA is not currently enabled.' });
      return;
    }
    const secret = decryptSecret(user.mfaSecretEncrypted);
    if (!verifyTotpCode(secret, parsed.data.code)) {
      res.status(401).json({ error: 'Invalid authenticator code.' });
      return;
    }
    await db
      .update(adminUsers)
      .set({ mfaEnabled: false, mfaSecretEncrypted: null, updatedAt: new Date() })
      .where(eq(adminUsers.id, req.admin!.id));
    await recordAuditLog({
      adminUserId: req.admin!.id,
      adminEmail: req.admin!.email,
      action: 'admin.mfa_disabled',
      targetType: 'admin_user',
      targetId: String(req.admin!.id),
      ipAddress: req.admin!.ipAddress,
      result: 'success',
    });
    res.json({ mfaEnabled: false });
  } catch (error) {
    console.error('MFA disable error:', error);
    res.status(500).json({ error: 'Unable to disable MFA.' });
  }
});

// Password Recovery (No enumeration; stores hashed single-use token with 30m TTL)
authRouter.post('/password-reset/request', async (req, res) => {
  const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
  try {
    const parsed = resetRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }
    const email = parsed.data.email.toLowerCase().trim();
    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.email, email));
    if (user && user.status === 'active') {
      const token = crypto.randomBytes(24).toString('base64url');
      await db.insert(passwordResetTokens).values({
        adminUserId: user.id,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });
      await recordAuditLog({
        adminUserId: user.id,
        adminEmail: email,
        action: 'admin.password_reset_requested',
        targetType: 'admin_user',
        targetId: String(user.id),
        ipAddress: ip,
        result: 'success',
      });
    }
    res.json({
      message: 'If an active administrator account matches that email, a recovery request has been logged. A Super Administrator can issue a direct single-use reset token from the Administrators panel.',
    });
  } catch (error) {
    console.error('Password reset request error:', error);
    res.status(500).json({ error: 'Unable to process password recovery request.' });
  }
});

authRouter.post('/password-reset/confirm', async (req, res) => {
  const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
  try {
    const parsed = resetConfirmSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reset submission.' });
      return;
    }
    const tokenHash = sha256Hex(parsed.data.token);
    const [row] = await db
      .select()
      .from(passwordResetTokens)
      .where(
        and(
          eq(passwordResetTokens.tokenHash, tokenHash),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, new Date()),
        ),
      );
    if (!row) {
      res.status(400).json({ error: 'Reset token is invalid or has expired.' });
      return;
    }
    const passwordHash = await hashPassword(parsed.data.newPassword);
    await db
      .update(adminUsers)
      .set({ passwordHash, failedLoginAttempts: 0, lockedUntil: null, updatedAt: new Date() })
      .where(eq(adminUsers.id, row.adminUserId));
    await db
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(eq(passwordResetTokens.id, row.id));
    await db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(eq(adminSessions.adminUserId, row.adminUserId));

    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.id, row.adminUserId));
    await recordAuditLog({
      adminUserId: row.adminUserId,
      adminEmail: user?.email || 'unknown',
      action: 'admin.password_reset_completed',
      targetType: 'admin_user',
      targetId: String(row.adminUserId),
      ipAddress: ip,
      result: 'success',
    });
    res.json({ ok: true, message: 'Password updated and existing sessions revoked.' });
  } catch (error) {
    console.error('Password reset confirm error:', error);
    res.status(500).json({ error: 'Unable to reset password.' });
  }
});
