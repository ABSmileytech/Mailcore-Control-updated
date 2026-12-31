import crypto from 'node:crypto';
import net from 'node:net';

// Ephemeral in-memory fallback keys when env vars are unset (never hardcoded secrets)
const EPHEMERAL_MFA_KEY = crypto.randomBytes(32);
const EPHEMERAL_PLATFORM_SECRET = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_ENTITLEMENT_SECRET = crypto.randomBytes(32).toString('hex');

export function getPlatformSigningSecret(): string {
  const configured = process.env['PLATFORM_API_SIGNING_SECRET'];
  if (configured?.trim()) return configured.trim();
  if (process.env['NODE_ENV'] === 'production') throw new Error('PLATFORM_API_SIGNING_SECRET is required in production.');
  return EPHEMERAL_PLATFORM_SECRET;
}

export function getPlatformKeyId(): string {
  const configured = process.env['PLATFORM_API_KEY_ID'];
  return configured && configured.trim().length > 0 ? configured.trim() : 'pk_preview_inbound';
}

export function getEntitlementSigningSecret(): string {
  const configured = process.env['ENTITLEMENT_SIGNING_SECRET'];
  if (configured?.trim()) return configured.trim();
  if (process.env['NODE_ENV'] === 'production') throw new Error('ENTITLEMENT_SIGNING_SECRET is required in production.');
  return EPHEMERAL_ENTITLEMENT_SECRET;
}

export function getClientSigningSecret(): string {
  const configured = process.env['CLIENT_API_SIGNING_SECRET'];
  return configured && configured.trim().length > 0 ? configured.trim() : getPlatformSigningSecret();
}

export function getClientKeyId(): string {
  const configured = process.env['CLIENT_API_KEY_ID'];
  return configured && configured.trim().length > 0 ? configured.trim() : 'pk_preview_outbound';
}

function getMfaEncryptionKey(): Buffer {
  const configured = process.env['MFA_ENCRYPTION_KEY'];
  if (configured && configured.trim().length > 0) {
    return crypto.createHash('sha256').update(configured.trim()).digest();
  }
  if (process.env['NODE_ENV'] === 'production') throw new Error('MFA_ENCRYPTION_KEY is required in production.');
  return EPHEMERAL_MFA_KEY;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Password hashing via Node scrypt with random 16-byte salt
const SCRYPT_KEYLEN = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derived, expectedBuf);
}

// AES-256-GCM encryption for TOTP secrets stored in PostgreSQL
export function encryptSecret(plaintext: string): string {
  const key = getMfaEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted secret format');
  const [ivHex, tagHex, dataHex] = parts;
  const key = getMfaEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// Base32 RFC 4648 + TOTP RFC 6238 (no external dependency)
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/=+$/, '').toUpperCase().replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function generateTotpCode(secretBase32: string, stepOffset = 0, timestampMs = Date.now()): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 30000) + stepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter & 0xffffffff, 4);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

export function verifyTotpCode(secretBase32: string, token: string, window = 1): boolean {
  const normalized = token.trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return false;
  for (let offset = -window; offset <= window; offset++) {
    const expected = generateTotpCode(secretBase32, offset);
    if (safeEqual(expected, normalized)) return true;
  }
  return false;
}

export function buildOtpauthUri(secretBase32: string, email: string, issuer = 'Mailcore Control'): string {
  const encodedIssuer = encodeURIComponent(issuer);
  const encodedAccount = encodeURIComponent(email);
  return `otpauth://totp/${encodedIssuer}:${encodedAccount}?secret=${secretBase32}&issuer=${encodedIssuer}&algorithm=SHA1&digits=6&period=30`;
}

// HMAC-SHA256 Request Signing for Versioned Client <-> Super Admin API
export interface SigningInput {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  rawBody: string;
}

export function buildCanonicalString(input: SigningInput): string {
  return [
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    sha256Hex(input.rawBody),
  ].join('\n');
}

export function signPlatformRequest(input: SigningInput, secret: string): string {
  const canonical = buildCanonicalString(input);
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

export function verifyPlatformSignature(
  input: SigningInput,
  providedSignature: string,
  secret: string,
  maxSkewSeconds = 300,
  nowMs = Date.now(),
): { valid: boolean; reason?: string } {
  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts)) {
    return { valid: false, reason: 'Invalid timestamp header' };
  }
  const skew = Math.abs(Math.floor(nowMs / 1000) - ts);
  if (skew > maxSkewSeconds) {
    return { valid: false, reason: `Timestamp outside allowed ${maxSkewSeconds}s window` };
  }
  if (!input.nonce || input.nonce.length < 12) {
    return { valid: false, reason: 'Nonce must be at least 12 characters' };
  }
  const expected = signPlatformRequest(input, secret);
  if (!safeEqual(expected, providedSignature.toLowerCase())) {
    return { valid: false, reason: 'Signature mismatch' };
  }
  return { valid: true };
}

// Canonical Entitlement & Licence Signing
function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`);
  return `{${entries.join(',')}}`;
}

export function signEntitlementPayload(payload: Record<string, unknown>, secret = getEntitlementSigningSecret()): string {
  const canonical = canonicalizeJson(payload);
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

export function verifyEntitlementSignature(
  payload: Record<string, unknown>,
  signature: string,
  secret = getEntitlementSigningSecret(),
): boolean {
  const expected = signEntitlementPayload(payload, secret);
  return safeEqual(expected, signature.toLowerCase());
}

export function generateLicenceKey(): string {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `MC-${part()}-${part()}-${part()}-${part()}`;
}

// IPv4 Exact & CIDR Allowlist Matcher
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

export function isIpAllowed(clientIp: string, allowlist: string[]): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  const normalized = clientIp.replace(/^::ffff:/, '').trim();
  for (const entry of allowlist) {
    const rule = entry.trim();
    if (!rule) continue;
    if (rule === normalized) return true;
    if (rule.includes('/')) {
      const [network, prefixStr] = rule.split('/');
      const prefix = Number(prefixStr);
      const netInt = ipv4ToInt(network);
      const ipInt = ipv4ToInt(normalized);
      if (netInt !== null && ipInt !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
        if ((ipInt & mask) === (netInt & mask)) return true;
      }
    }
  }
  return false;
}

// Outbound SSRF Guard for Client Webmail API Requests
export function validateOutboundBaseUrl(rawUrl: string): { safe: boolean; reason?: string; parsed?: URL } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'Invalid URL format' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: 'Only http:// and https:// URLs are permitted' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === 'metadata.google.internal' ||
    hostname === '169.254.169.254' ||
    hostname === '::1' ||
    hostname.endsWith('.local')
  ) {
    return { safe: false, reason: 'Blocked loopback or metadata host' };
  }
  if (net.isIP(hostname) === 4) {
    const octets = hostname.split('.').map(Number);
    if (
      octets[0] === 127 ||
      octets[0] === 10 ||
      octets[0] === 0 ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168)
    ) {
      return { safe: false, reason: 'Blocked private or loopback IPv4 address' };
    }
  }
  return { safe: true, parsed };
}
