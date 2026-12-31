import type { Request, Response } from 'express';
import { createApp } from './app.ts';

let app: ReturnType<typeof createApp> | null = null;
let initError: unknown = null;

try {
  app = createApp();
} catch (error) {
  initError = error;
  console.error('[Mailcore] Vercel server initialization failed:', error);
}

export default function handler(req: Request, res: Response) {
  if (!app) {
    console.error('[Mailcore] Handling request after init failure:', initError);
    res.status(500).json({ error: 'Server failed to initialize. Check Vercel Runtime Logs.' });
    return;
  }
  return app(req, res);
}
