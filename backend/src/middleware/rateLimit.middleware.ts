import type { Request, Response } from "express";
import { rateLimit } from "express-rate-limit";

const tooMany = (message: string) => (_req: Request, res: Response) => {
  res.status(429).json({ success: false, source: "app", code: "RATE_LIMITED", message });
};

/** Every request, counted per IP before the body is parsed, so a flood of large uploads is cheap to refuse. */
export const apiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.RATE_LIMIT_PER_MINUTE) || 120,
  // The host's health probe must never be throttled.
  skip: (req) => req.path === "/health",
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooMany("Too many requests from this device. Wait a minute and try again."),
});

/**
 * The routes that call Gemini. The client ID is self-issued, so without this anyone who knows the
 * URL could spend the server's AI quota.
 */
export const aiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.AI_RATE_LIMIT_PER_MINUTE) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooMany("Too many AI requests in a short time. Wait a minute and try again."),
});
