# Mailcore Control ↔ MailHarbor Integration & Deployment Guide

## 1. Architecture Isolation

Mailcore Control (Super Admin) and **MailHarbor** (Customer-Facing Webmail Client) operate as completely independent applications:

- Separate domains, GitHub repositories, Express/React runtimes, and PostgreSQL databases.
- Mailcore Control uses its dedicated Cloud SQL PostgreSQL instance (`src/db/schema.ts`).
- MailHarbor uses its independent Supabase PostgreSQL database (`drizzle/0001_initial_schema.sql`) or file-backed preview store (`.data/mailharbor.json`).
- Zero shared cookies, sessions, passwords, or direct database connections.
- All cross-application calls go through the versioned REST API (`/api/v1/platform/*`).

## 2. Asymmetric JWT Authentication (EdDSA / RS256 / ES256)

Outbound requests from **Mailcore Control → MailHarbor** carry an asymmetric signed JWT matching MailHarbor's security contract:

```text
Authorization: Bearer <SIGNED_JWT>
X-Idempotency-Key: <UUID for POST / PUT / PATCH>
X-Platform-Key-Id: <PLATFORM_API_KEY_ID>
```

JWT header & claims:

```json
// Header
{ "alg": "EdDSA", "typ": "JWT", "kid": "mc_admin_key_1" }

// Payload
{
  "iss": "mailcore-super-admin",
  "aud": "mailharbor-platform-api",
  "sub": "mc_admin_key_1",
  "iat": 1798710000,
  "exp": 1798710120,
  "jti": "9c3f1d7a-...",
  "method": "PUT",
  "path": "/api/v1/platform/tenants/tnt_123/subscription",
  "bodyHash": "<sha256-hex-of-raw-body>"
}
```

MailHarbor validates:
1. Asymmetric signature using `PLATFORM_ADMIN_PUBLIC_KEY_PEM` (copy directly from **API & Monitoring → MailHarbor Integration**).
2. Issuer (`iss`) and audience (`aud`).
3. Clock skew (`iat` / `exp`).
4. Single-use replay identifier (`jti`).
5. Idempotency key (`X-Idempotency-Key`).

Inbound requests from **MailHarbor → Mailcore Control** accept asymmetric Bearer JWTs (verified against `MAILHARBOR_PUBLIC_KEY_PEM` when configured, with `jti` replay protection in `api_nonces`) or HMAC-SHA256 fallback (`X-Platform-Signature`).

## 3. Versioned Platform Endpoints (`/api/v1/platform/*`)

| Method | Path | Direction | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/platform/health` | Both | Connectivity, version, and API health |
| `POST` | `/api/v1/platform/tenants` | Client → Admin / Admin → Client | Idempotent tenant provisioning, default Free plan, licence, and signed entitlement |
| `GET` | `/api/v1/platform/tenants/{tenantId}` | Both | Fetch tenant status, subscription, licence, and latest entitlement |
| `PATCH` | `/api/v1/platform/tenants/{tenantId}/status` | Admin → Client | Suspend or reactivate tenant access without deleting email data |
| `PUT` | `/api/v1/platform/tenants/{tenantId}/subscription` | Admin → Client | Push plan limits (`maxUsers`, `maxPrimaryMailboxes`, `maxConnectedAccounts`, `maxTotalMailboxes`, `storageLimitMb`, `entitlementToken`) |
| `GET` | `/api/v1/platform/tenants/{tenantId}/usage` | Admin → Client | Pull aggregate user counts, mailbox counts, and storage usage (zero email contents or mailbox passwords) |
| `POST` | `/api/v1/platform/tenants/{tenantId}/usage` | Client → Admin | Push updated aggregate usage telemetry from MailHarbor |
| `POST` | `/api/v1/platform/licences/validate` | Client → Admin | Validate licence key status, expiration, and signature integrity |

## 4. Stage 1 Free Plan Entitlements (Matched to MailHarbor)

Default limits issued to every new tenant:

- `maxUsers`: `1`
- `maxPrimaryMailboxes`: `1`
- `maxConnectedAccounts`: `3`
- `maxTotalMailboxes`: `4`
- `storageLimitMb`: `5120` (5 GB)

Each entitlement includes both a canonical HMAC `signature` and an asymmetric JWS `entitlementToken` signed with Mailcore Control's private key (`EdDSA` / `RS256` / `ES256`), allowing MailHarbor to verify entitlements offline using `PLATFORM_ADMIN_PUBLIC_KEY_PEM` during administrative API outages (within the cached grace period).

## 5. Connecting Both Applications

### On Mailcore Control (Super Admin)
```env
CLIENT_API_BASE_URL=https://your-mailharbor-domain.example.com
PLATFORM_JWT_ALGORITHM=EdDSA
PLATFORM_JWT_ISSUER=mailcore-super-admin
PLATFORM_JWT_AUDIENCE=mailharbor-platform-api
PLATFORM_API_KEY_ID=mc_admin_key_1
PLATFORM_ADMIN_PRIVATE_KEY_PEM="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
PLATFORM_ADMIN_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
MAILHARBOR_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
```

### On MailHarbor (Client Webmail)
```env
DATABASE_URL=postgres://...
CREDENTIAL_ENCRYPTION_KEY=...
SESSION_SECRET=...
PLATFORM_ADMIN_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
```

## 6. Running Automated Tests

```bash
npm test
```
