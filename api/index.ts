import type { Request, Response } from "express";
import { createApp } from "../src/server/app.ts";

// Reuse one Express application per warm Vercel instance.
const app = createApp();
export default function handler(req: Request, res: Response) {
  return app(req, res);
}
