# Mailcore Control and MailHarbor deployment architecture

## Database boundary

Deploy these as two independent Vercel projects. Mailcore Control uses only its own Supabase PostgreSQL project through `DATABASE_URL`. MailHarbor uses only its own Supabase PostgreSQL project through its separate `DATABASE_URL`. Never copy either database URL into the other project. No direct database links, foreign data wrappers, shared service-role keys, or shared database passwords are part of this architecture.

The repositories and Vercel environment variable sets must remain independent. Apply each application's existing migrations only to its own Supabase project after taking a backup and reviewing the SQL. Do not run a schema push against production as part of deployment.

## Application responsibility

- Mailcore Control owns administrators, platform tenant registry, plans, subscriptions, licences, entitlements and platform audit history.
- MailHarbor owns customers, tenant workspaces, mailbox connection details, encrypted IMAP/SMTP credentials, contacts, signatures and customer preferences.
- Cross-application information is exchanged only through HTTPS APIs.

## Vercel projects

Create one Vercel project per repository. Set each project's Root Directory to its repository root and use the repository's `npm run build` command. Mailcore Control serves its Express API through `api/index.ts` and its Vite frontend from `dist`. MailHarbor serves its API through its existing `api/index.ts` and its Vite frontend from `dist`. Assign separate domains, for example `admin.example.com` and `mail.example.com`.

## Environment configuration

Copy the relevant `.env.example` into Vercel Project Settings, then supply actual values through Vercel's encrypted environment variable interface. Never commit `.env` files. Use the Supabase connection pooler URL for serverless PostgreSQL access where appropriate. The two `DATABASE_URL` values must be different.

Mailcore Control must hold its platform JWT private key. MailHarbor must hold only the corresponding public verification key for requests initiated by Mailcore Control. Private signing keys, database passwords, credential encryption keys and session secrets must be server-only variables, never `VITE_` variables.

Production startup must not rely on generated ephemeral signing, session or mailbox encryption keys. Generate stable secrets before deployment and retain backups securely. Changing `CREDENTIAL_ENCRYPTION_KEY` without a planned key-rotation/migration procedure can make previously stored mailbox credentials unreadable.

## Vercel runtime limitations

Vercel functions are request/response serverless functions. They are suitable for web APIs and on-demand mailbox operations, but not for permanent IMAP IDLE sessions or always-running mailbox workers. Continuous mailbox polling/synchronisation should run in a separate worker runtime or managed job service, while both applications and both databases remain on their current architecture.

## Current integration status and important limitation

The codebases contain platform API routes and asymmetric request verification, but the registration path in MailHarbor currently creates the local tenant and entitlement without delivering a provisioning event to Mailcore Control. The existing Mailcore Control inbound API also supports both asymmetric JWT and a legacy HMAC request mode. A production-ready end-to-end provisioning outbox, MailHarbor-to-Mailcore signing identity, durable retry worker and reconciliation job still need to be implemented and tested before the registration-to-platform-registry workflow can be called complete. Do not infer completion from successful API health checks.

The existing entitlement payload formats and status update contracts also need a single versioned contract test between the repositories before production activation.
