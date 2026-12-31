import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { authRouter } from './routes-auth.ts';
import { adminRouter } from './routes-admin.ts';
import { platformRouter } from './routes-platform.ts';
import type { AdminRequest } from './auth-middleware.ts';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      frameguard: false,
    }),
  );

  // Scoped CORS (no wildcard * on authenticated routes)
  const allowedOrigins = (process.env['CORS_ALLOWED_ORIGINS'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && (allowedOrigins.includes(origin) || origin === process.env['APP_URL'])) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Platform-Key-Id, X-Platform-Timestamp, X-Platform-Nonce, X-Platform-Signature, X-Idempotency-Key',
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Preserve exact rawBody for HMAC-SHA256 verification on /api/v1/platform/*
  app.use(
    express.json({
      limit: '1mb',
      verify: (req: AdminRequest, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
  );

  // Public basic liveness endpoint (zero sensitive internals, no DB probe)
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mailcore-super-admin' });
  });

  // Independent Admin Console Authentication
  app.use('/api/admin/auth', authRouter);

  // Versioned Server-to-Server Platform Integration API (HMAC-SHA256)
  app.use('/api/v1/platform', platformRouter);

  // Protected Administrative Console APIs (RBAC + Session/Token Auth)
  app.use('/api/admin', adminRouter);

  // Unknown API route JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Global error handler (sanitized responses)
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled server error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
