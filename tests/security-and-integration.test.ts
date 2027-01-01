import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  generateLicenceKey,
  generateTotpCode,
  generateTotpSecret,
  hashPassword,
  isIpAllowed,
  signEntitlementPayload,
  signPlatformRequest,
  validateOutboundBaseUrl,
  verifyEntitlementSignature,
  verifyPassword,
  verifyPlatformSignature,
  verifyTotpCode,
} from '../src/server/crypto.ts';
import { ROLE_DEFINITIONS } from '../src/server/seed.ts';
import {
  getPublicJwtMetadata,
  signAsymmetricJwt,
  verifyAsymmetricJwt,
} from '../src/server/asymmetric-jwt.ts';
import {
  extractRemoteEntitlementVersion,
  isLicenceKeyConflictResponse,
  isStaleEntitlementVersionResponse,
  isTenantNotFoundResponse,
} from '../src/server/client-api.ts';
import {
  isPlaceholderLicenceKey,
  makeUnassignedLicenceKey,
} from '../src/server/entitlements.ts';

describe('Administrator Authentication & Cryptography', () => {
  it('hashes passwords with unique per-user salt via scrypt and verifies accurately', async () => {
    const pw = 'StrongAdmin#Pass2026!';
    const h1 = await hashPassword(pw);
    const h2 = await hashPassword(pw);

    assert.ok(h1.startsWith('scrypt:'));
    assert.notEqual(h1, h2, 'Salts must differ for identical passwords');
    assert.equal(await verifyPassword(pw, h1), true);
    assert.equal(await verifyPassword('WrongPassword!', h1), false);
    assert.equal(await verifyPassword(pw, 'plaintext'), false);
  });

  it('encrypts and decrypts TOTP MFA secrets with AES-256-GCM', () => {
    const secret = generateTotpSecret();
    const encrypted = encryptSecret(secret);
    assert.notEqual(encrypted, secret);
    assert.equal(encrypted.split(':').length, 3);
    assert.equal(decryptSecret(encrypted), secret);
  });

  it('generates and validates RFC 6238 TOTP MFA codes', () => {
    const secret = generateTotpSecret();
    const currentCode = generateTotpCode(secret, 0);
    assert.match(currentCode, /^\d{6}$/);
    assert.equal(verifyTotpCode(secret, currentCode), true);
    assert.equal(verifyTotpCode(secret, '000000') && currentCode !== '000000', false);
    assert.equal(verifyTotpCode(secret, 'abc123'), false);
  });
});

describe('Role-Based Access Control (RBAC)', () => {
  it('defines all four required administrative roles with least-privilege scoping', () => {
    const codes = ROLE_DEFINITIONS.map((r) => r.code);
    assert.ok(codes.includes('super_admin'));
    assert.ok(codes.includes('platform_admin'));
    assert.ok(codes.includes('support_admin'));
    assert.ok(codes.includes('read_only_admin'));

    const superPerms: readonly string[] = ROLE_DEFINITIONS.find((r) => r.code === 'super_admin')!.permissions;
    const readOnlyPerms: readonly string[] = ROLE_DEFINITIONS.find((r) => r.code === 'read_only_admin')!.permissions;
    const supportPerms: readonly string[] = ROLE_DEFINITIONS.find((r) => r.code === 'support_admin')!.permissions;

    assert.ok(superPerms.includes('admins.write'));
    assert.ok(superPerms.includes('settings.write'));
    assert.ok(!readOnlyPerms.includes('tenants.write'));
    assert.ok(!readOnlyPerms.includes('tenants.suspend'));
    assert.ok(!readOnlyPerms.includes('admins.write'));
    assert.ok(supportPerms.includes('tenants.suspend'));
    assert.ok(!supportPerms.includes('plans.write'));
  });
});

describe('Versioned Platform API Signing & Replay Protection', () => {
  const secret = 'test-signing-secret-for-unit-verification';
  const rawBody = JSON.stringify({
    tenantId: 'tnt_acme_01',
    organizationName: 'Acme Mail',
    primaryDomain: 'acme.example',
    contactEmail: 'admin@acme.example',
  });

  it('verifies valid HMAC-SHA256 signed provisioning requests', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const input = {
      method: 'POST',
      path: '/api/v1/platform/tenants',
      timestamp: String(nowSec),
      nonce: crypto.randomBytes(16).toString('hex'),
      rawBody,
    };
    const sig = signPlatformRequest(input, secret);
    const result = verifyPlatformSignature(input, sig, secret, 300, nowSec * 1000);
    assert.equal(result.valid, true);
  });

  it('rejects tampered payloads and wrong secrets', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const input = {
      method: 'POST',
      path: '/api/v1/platform/tenants',
      timestamp: String(nowSec),
      nonce: crypto.randomBytes(16).toString('hex'),
      rawBody,
    };
    const sig = signPlatformRequest(input, secret);

    const tampered = { ...input, rawBody: rawBody.replace('Acme Mail', 'Evil Mail') };
    assert.equal(verifyPlatformSignature(tampered, sig, secret, 300, nowSec * 1000).valid, false);
    assert.equal(verifyPlatformSignature(input, sig, 'wrong-secret', 300, nowSec * 1000).valid, false);
  });

  it('rejects stale timestamps outside replay window and short nonces', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const staleInput = {
      method: 'POST',
      path: '/api/v1/platform/tenants',
      timestamp: String(nowSec - 600),
      nonce: crypto.randomBytes(16).toString('hex'),
      rawBody,
    };
    const staleSig = signPlatformRequest(staleInput, secret);
    assert.equal(verifyPlatformSignature(staleInput, staleSig, secret, 300, nowSec * 1000).valid, false);

    const shortNonce = { ...staleInput, timestamp: String(nowSec), nonce: 'short' };
    const shortSig = signPlatformRequest(shortNonce, secret);
    assert.equal(verifyPlatformSignature(shortNonce, shortSig, secret, 300, nowSec * 1000).valid, false);
  });
});

describe('Signed Entitlements & Licence Integrity', () => {
  it('signs canonical entitlement JSON and detects tampering with mailbox limits', () => {
    const entitlement = {
      tenantId: 'tnt_free_01',
      licenceKey: generateLicenceKey(),
      planCode: 'free',
      maxUsers: 1,
      maxPrimaryMailboxes: 1,
      maxConnectedAccounts: 3,
      maxTotalMailboxes: 4,
      storageLimitMb: 5120,
      status: 'active',
      version: 1,
      issuedAt: '2026-12-31T00:00:00.000Z',
      expiresAt: null,
    };
    assert.match(entitlement.licenceKey, /^MC-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);

    const signature = signEntitlementPayload(entitlement, 'entitlement-secret');
    assert.equal(verifyEntitlementSignature(entitlement, signature, 'entitlement-secret'), true);

    const escalated = { ...entitlement, maxTotalMailboxes: 50 };
    assert.equal(verifyEntitlementSignature(escalated, signature, 'entitlement-secret'), false);
  });
});

describe('IP Allowlist & Outbound SSRF Protection', () => {
  it('enforces exact IPv4 and CIDR allowlist rules', () => {
    assert.equal(isIpAllowed('203.0.113.42', ['203.0.113.0/24']), true);
    assert.equal(isIpAllowed('198.51.100.10', ['203.0.113.0/24']), false);
    assert.equal(isIpAllowed('198.51.100.10', ['198.51.100.10']), true);
    assert.equal(isIpAllowed('198.51.100.10', []), true);
  });

  it('blocks loopback, metadata, and private RFC1918 outbound URLs', () => {
    assert.equal(validateOutboundBaseUrl('http://127.0.0.1:8080').safe, false);
    assert.equal(validateOutboundBaseUrl('http://localhost:3000').safe, false);
    assert.equal(validateOutboundBaseUrl('http://169.254.169.254/latest/meta-data').safe, false);
    assert.equal(validateOutboundBaseUrl('http://10.0.0.5').safe, false);
    assert.equal(validateOutboundBaseUrl('https://api.customer-webmail.example.com').safe, true);
    assert.equal(validateOutboundBaseUrl('ftp://api.customer-webmail.example.com').safe, false);
  });
});

describe('MailHarbor Asymmetric JWT Authentication (EdDSA / RS256 / ES256)', () => {
  it('signs and verifies active EdDSA JWTs with iss, aud, jti, and bodyHash claims', () => {
    const meta = getPublicJwtMetadata();
    const signed1 = signAsymmetricJwt({ method: 'PUT', path: '/api/v1/platform/tenants/t1/subscription', bodyHash: 'abc123' });
    const signed2 = signAsymmetricJwt({ method: 'PUT', path: '/api/v1/platform/tenants/t1/subscription', bodyHash: 'abc123' });

    assert.notEqual(signed1.payload.jti, signed2.payload.jti, 'Each request must carry a unique jti');

    const ok = verifyAsymmetricJwt(signed1.token, {
      publicKeyPem: meta.publicKeyPem,
      expectedIssuer: meta.issuer,
      expectedAudience: meta.audience,
      allowedAlgorithms: ['EdDSA', 'RS256', 'ES256'],
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.payload?.iss, meta.issuer);
    assert.equal(ok.payload?.aud, meta.audience);

    // Issuer / audience mismatch must fail
    assert.equal(
      verifyAsymmetricJwt(signed1.token, {
        publicKeyPem: meta.publicKeyPem,
        expectedIssuer: 'wrong-issuer',
        expectedAudience: meta.audience,
      }).valid,
      false,
    );
    assert.equal(
      verifyAsymmetricJwt(signed1.token, {
        publicKeyPem: meta.publicKeyPem,
        expectedIssuer: meta.issuer,
        expectedAudience: 'wrong-audience',
      }).valid,
      false,
    );

    // Expired token must fail
    assert.equal(
      verifyAsymmetricJwt(signed1.token, {
        publicKeyPem: meta.publicKeyPem,
        expectedIssuer: meta.issuer,
        expectedAudience: meta.audience,
        nowSec: signed1.payload.exp + 300,
      }).valid,
      false,
    );

    // Tampered payload must fail signature verification
    const parts = signed1.token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...signed1.payload, bodyHash: 'evil' })).toString('base64url');
    assert.equal(
      verifyAsymmetricJwt(`${parts[0]}.${forgedPayload}.${parts[2]}`, {
        publicKeyPem: meta.publicKeyPem,
      }).valid,
      false,
    );
  });

  it('supports RS256 and ES256 asymmetric key pairs for MailHarbor compatibility', () => {
    const rsa = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const rsaSigned = signAsymmetricJwt({ scope: 'platform:admin' }, { algorithm: 'RS256', privateKeyPem: rsa.privateKey, keyId: 'rsa_1' });
    assert.equal(
      verifyAsymmetricJwt(rsaSigned.token, {
        publicKeyPem: rsa.publicKey,
        allowedAlgorithms: ['RS256'],
      }).valid,
      true,
    );

    const ec = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const ecSigned = signAsymmetricJwt({ scope: 'platform:admin' }, { algorithm: 'ES256', privateKeyPem: ec.privateKey, keyId: 'ec_1' });
    assert.equal(
      verifyAsymmetricJwt(ecSigned.token, {
        publicKeyPem: ec.publicKey,
        allowedAlgorithms: ['ES256'],
      }).valid,
      true,
    );
  });
});

describe('Outbound MailHarbor 404 Tenant Auto-Provision Detection', () => {
  it('detects MailHarbor missing-tenant 404 responses and ignores unrelated errors', () => {
    assert.equal(
      isTenantNotFoundResponse({
        statusCode: 404,
        error:
          'MailHarbor API returned HTTP 404: Tenant not found for this tenantId. Provision the tenant first via POST /api/v1/platform/tenants or link its externalTenantId.',
        data: null,
      }),
      true,
    );
    assert.equal(
      isTenantNotFoundResponse({
        statusCode: 404,
        error: 'MailHarbor API returned HTTP 404',
        data: { error: 'Tenant not found.' },
      }),
      true,
    );
    assert.equal(
      isTenantNotFoundResponse({
        statusCode: 404,
        error: 'MailHarbor API returned HTTP 404: Route not found.',
        data: { error: 'Route not found.' },
      }),
      false,
    );
    assert.equal(
      isTenantNotFoundResponse({
        statusCode: 500,
        error: 'Tenant not found.',
        data: null,
      }),
      false,
    );
    assert.equal(
      isTenantNotFoundResponse({
        statusCode: 200,
        error: undefined,
        data: { ok: true },
      }),
      false,
    );
  });

  it('detects stale entitlement version 409 conflicts and extracts remote version numbers', () => {
    assert.equal(
      isStaleEntitlementVersionResponse({
        statusCode: 409,
        error: 'MailHarbor API returned HTTP 409: Stale entitlement version ignored.',
        data: null,
      }),
      true,
    );
    assert.equal(
      isStaleEntitlementVersionResponse({
        statusCode: 409,
        error: 'MailHarbor API returned HTTP 409',
        data: { error: 'Duplicate tenant already exists.' },
      }),
      false,
    );
    assert.equal(
      isStaleEntitlementVersionResponse({
        statusCode: 400,
        error: 'Stale entitlement version ignored.',
        data: null,
      }),
      false,
    );

    assert.equal(extractRemoteEntitlementVersion({ currentVersion: 7 }), 7);
    assert.equal(extractRemoteEntitlementVersion({ entitlement: { version: 12 } }), 12);
    assert.equal(
      extractRemoteEntitlementVersion({
        tenant: { id: 't1', subscription: { entitlementVersion: 4 } },
        subscription: { entitlementVersion: 9 },
      }),
      9,
    );
    assert.equal(extractRemoteEntitlementVersion({ ok: true }), null);
  });

  it('generates distinct per-tenant unassigned keys and detects 409 licence-key conflicts', () => {
    const keyA = makeUnassignedLicenceKey('32251cab-d89a-49fc-9093-a596c99d460b');
    const keyB = makeUnassignedLicenceKey('5375bf6e-24e1-4d6d-b538-19bac0e3b446');
    assert.notEqual(keyA, keyB);
    assert.equal(keyA, makeUnassignedLicenceKey('32251cab-d89a-49fc-9093-a596c99d460b'));
    assert.equal(isPlaceholderLicenceKey('UNASSIGNED'), true);
    assert.equal(isPlaceholderLicenceKey(keyA), true);
    assert.equal(isPlaceholderLicenceKey('MC-1234-5678-90AB-CDEF'), false);

    assert.equal(
      isLicenceKeyConflictResponse({
        statusCode: 409,
        error: 'MailHarbor API returned HTTP 409: This licence key is already assigned to a different tenant.',
        data: null,
      }),
      true,
    );
    assert.equal(
      isLicenceKeyConflictResponse({
        statusCode: 409,
        error: 'MailHarbor API returned HTTP 409: Stale entitlement version ignored.',
        data: null,
      }),
      false,
    );
  });
});
