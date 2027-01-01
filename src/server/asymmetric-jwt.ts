import crypto from 'node:crypto';
import { sha256Hex } from './crypto.ts';

export type AsymmetricAlgorithm = 'EdDSA' | 'RS256' | 'ES256';

interface ActiveKeyPair {
  algorithm: AsymmetricAlgorithm;
  keyId: string;
  privateKeyPem: string;
  publicKeyPem: string;
  ephemeral: boolean;
}

let cachedKeyPair: ActiveKeyPair | null = null;

function normalizePem(raw: string | undefined): string {
  if (!raw) return '';
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function resolveAlgorithm(): AsymmetricAlgorithm {
  const envAlgo = (process.env['PLATFORM_JWT_ALGORITHM'] || 'EdDSA').trim();
  if (envAlgo === 'RS256' || envAlgo === 'ES256' || envAlgo === 'EdDSA') {
    return envAlgo;
  }
  return 'EdDSA';
}

export function getJwtIssuer(): string {
  return (process.env['PLATFORM_JWT_ISSUER'] || 'mailcore-super-admin').trim();
}

export function getJwtAudience(): string {
  return (process.env['PLATFORM_JWT_AUDIENCE'] || 'mailharbor-platform-api').trim();
}

export function getActiveAsymmetricKeyPair(): ActiveKeyPair {
  if (cachedKeyPair) return cachedKeyPair;

  const algo = resolveAlgorithm();
  const keyId = (process.env['PLATFORM_API_KEY_ID'] || 'mc_admin_key_1').trim();
  const envPrivate = normalizePem(process.env['PLATFORM_ADMIN_PRIVATE_KEY_PEM']);
  const envPublic = normalizePem(process.env['PLATFORM_ADMIN_PUBLIC_KEY_PEM']);
  if (process.env['NODE_ENV'] === 'production' && !envPrivate) {
    throw new Error('PLATFORM_ADMIN_PRIVATE_KEY_PEM is required in production; ephemeral signing keys are not permitted.');
  }

  if (envPrivate) {
    let privateKeyObj: crypto.KeyObject;
    try {
      privateKeyObj = crypto.createPrivateKey(envPrivate);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid key format';
      throw new Error(
        `Invalid PLATFORM_ADMIN_PRIVATE_KEY_PEM (${msg}). Use a PKCS#8 PEM private key with -----BEGIN PRIVATE KEY----- headers and \\n line breaks.`,
      );
    }
    const derivedPublicPem = envPublic
      ? envPublic
      : crypto
          .createPublicKey(privateKeyObj)
          .export({ type: 'spki', format: 'pem' })
          .toString();

    const detectedAlgo: AsymmetricAlgorithm =
      privateKeyObj.asymmetricKeyType === 'rsa'
        ? 'RS256'
        : privateKeyObj.asymmetricKeyType === 'ec'
          ? 'ES256'
          : 'EdDSA';

    cachedKeyPair = {
      algorithm: detectedAlgo,
      keyId,
      privateKeyPem: envPrivate,
      publicKeyPem: derivedPublicPem,
      ephemeral: false,
    };
    return cachedKeyPair;
  }

  // Ephemeral Ed25519 / RSA / EC key pair generated in memory when env key is unset
  if (algo === 'RS256') {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    cachedKeyPair = {
      algorithm: 'RS256',
      keyId: `${keyId}_ephemeral`,
      privateKeyPem: privateKey,
      publicKeyPem: publicKey,
      ephemeral: true,
    };
    return cachedKeyPair;
  }

  if (algo === 'ES256') {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    cachedKeyPair = {
      algorithm: 'ES256',
      keyId: `${keyId}_ephemeral`,
      privateKeyPem: privateKey,
      publicKeyPem: publicKey,
      ephemeral: true,
    };
    return cachedKeyPair;
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  cachedKeyPair = {
    algorithm: 'EdDSA',
    keyId: `${keyId}_ephemeral`,
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
    ephemeral: true,
  };
  return cachedKeyPair;
}

export function getPublicJwtMetadata() {
  const kp = getActiveAsymmetricKeyPair();
  return {
    algorithm: kp.algorithm,
    keyId: kp.keyId,
    issuer: getJwtIssuer(),
    audience: getJwtAudience(),
    publicKeyPem: kp.publicKeyPem,
    publicKeyFingerprint: sha256Hex(kp.publicKeyPem).slice(0, 16),
    ephemeral: kp.ephemeral,
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  let str = input.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4 !== 0) str += '=';
  return Buffer.from(str, 'base64');
}

export interface PlatformJwtClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  method?: string;
  path?: string;
  bodyHash?: string;
  [key: string]: unknown;
}

export function signAsymmetricJwt(
  extraClaims: Record<string, unknown>,
  options?: {
    ttlSeconds?: number;
    algorithm?: AsymmetricAlgorithm;
    privateKeyPem?: string;
    keyId?: string;
    issuer?: string;
    audience?: string;
  },
): { token: string; header: Record<string, string>; payload: PlatformJwtClaims } {
  const kp = getActiveAsymmetricKeyPair();
  const algorithm = options?.algorithm || kp.algorithm;
  const privateKeyPem = options?.privateKeyPem || kp.privateKeyPem;
  const keyId = options?.keyId || kp.keyId;
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(options?.ttlSeconds ?? 120, 30), 3600);
  const jti = crypto.randomUUID();

  const header = {
    alg: algorithm,
    typ: 'JWT',
    kid: keyId,
  };

  const payload: PlatformJwtClaims = {
    iss: options?.issuer || getJwtIssuer(),
    aud: options?.audience || getJwtAudience(),
    sub: keyId,
    iat: nowSec,
    exp: nowSec + ttl,
    jti,
    ...extraClaims,
  };

  const headerSeg = base64UrlEncode(JSON.stringify(header));
  const payloadSeg = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerSeg}.${payloadSeg}`;

  let sigBuffer: Buffer;
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  if (algorithm === 'EdDSA') {
    sigBuffer = crypto.sign(null, Buffer.from(signingInput, 'utf8'), keyObj);
  } else if (algorithm === 'RS256') {
    sigBuffer = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), keyObj);
  } else if (algorithm === 'ES256') {
    sigBuffer = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: keyObj,
      dsaEncoding: 'ieee-p1363',
    });
  } else {
    throw new Error(`Unsupported JWT algorithm: ${algorithm}`);
  }

  return {
    token: `${signingInput}.${base64UrlEncode(sigBuffer)}`,
    header,
    payload,
  };
}

export function verifyAsymmetricJwt(
  token: string,
  options: {
    publicKeyPem: string;
    expectedIssuer?: string;
    expectedAudience?: string;
    allowedAlgorithms?: AsymmetricAlgorithm[];
    maxSkewSeconds?: number;
    nowSec?: number;
  },
): { valid: boolean; reason?: string; header?: Record<string, unknown>; payload?: PlatformJwtClaims } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { valid: false, reason: 'Malformed JWT structure.' };
    }
    const [headerSeg, payloadSeg, sigSeg] = parts;
    const header = JSON.parse(base64UrlDecode(headerSeg).toString('utf8')) as Record<string, unknown>;
    const payload = JSON.parse(base64UrlDecode(payloadSeg).toString('utf8')) as PlatformJwtClaims;
    const sigBuffer = base64UrlDecode(sigSeg);

    const alg = String(header['alg'] || '') as AsymmetricAlgorithm;
    const allowed = options.allowedAlgorithms ?? ['EdDSA', 'RS256', 'ES256'];
    if (!allowed.includes(alg)) {
      return { valid: false, reason: `Unsupported or disallowed JWT algorithm: ${alg}` };
    }

    const signingInput = `${headerSeg}.${payloadSeg}`;
    const pubKey = crypto.createPublicKey(normalizePem(options.publicKeyPem));
    let verified = false;
    if (alg === 'EdDSA') {
      verified = crypto.verify(null, Buffer.from(signingInput, 'utf8'), pubKey, sigBuffer);
    } else if (alg === 'RS256') {
      verified = crypto.verify('sha256', Buffer.from(signingInput, 'utf8'), pubKey, sigBuffer);
    } else if (alg === 'ES256') {
      verified = crypto.verify(
        'sha256',
        Buffer.from(signingInput, 'utf8'),
        { key: pubKey, dsaEncoding: 'ieee-p1363' },
        sigBuffer,
      );
    }

    if (!verified) {
      return { valid: false, reason: 'Invalid asymmetric JWT signature.' };
    }

    const now = options.nowSec ?? Math.floor(Date.now() / 1000);
    const skew = options.maxSkewSeconds ?? 60;

    if (typeof payload.iat !== 'number' || payload.iat > now + skew) {
      return { valid: false, reason: 'JWT issued-at claim is invalid or in the future.' };
    }
    if (typeof payload.exp !== 'number' || payload.exp < now - skew) {
      return { valid: false, reason: 'JWT has expired.' };
    }
    if (options.expectedIssuer && payload.iss !== options.expectedIssuer) {
      return { valid: false, reason: `Invalid issuer (expected ${options.expectedIssuer}).` };
    }
    if (options.expectedAudience && payload.aud !== options.expectedAudience) {
      return { valid: false, reason: `Invalid audience (expected ${options.expectedAudience}).` };
    }
    if (!payload.jti || typeof payload.jti !== 'string' || payload.jti.length < 8) {
      return { valid: false, reason: 'Missing or invalid replay identifier (jti).' };
    }

    return { valid: true, header, payload };
  } catch {
    return { valid: false, reason: 'Failed to parse or verify asymmetric JWT.' };
  }
}

export function getInboundMailHarborPublicKeyPem(): string {
  return normalizePem(process.env['MAILHARBOR_PUBLIC_KEY_PEM']);
}
