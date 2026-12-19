import type { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { Ratelimit } from "@upstash/ratelimit";
import { redis } from "../config/redis.js";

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

/** Null when Redis is not configured: the per-client limit is then skipped. */
const clientAiLimiter = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(10, "1 m"),
      prefix: "ratelimit:ai",
      // If Redis has not answered by then, the request is let through.
      timeout: 2_000,
    })
  : null;

/**
 * At most 10 requests a minute per client ID (per IP if there is none) on the expensive plan
 * routes, counted in Redis so the limit holds across server instances and restarts.
 * Fails open: without Redis, or if Redis cannot be reached, the request goes ahead.
 */
export async function clientAiRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!clientAiLimiter) {
    next();
    return;
  }

  let result;
  try {
    result = await clientAiLimiter.limit(req.get("x-client-id")?.trim() || req.ip || "unknown");
  } catch (err) {
    console.warn("Redis rate limit check failed, letting the request through:", err instanceof Error ? err.message : err);
    next();
    return;
  }
  // The limiter's background bookkeeping must not surface as an unhandled rejection.
  result.pending.catch(() => {});

  if (result.success) {
    next();
    return;
  }

  const message = "Too many requests, please wait a moment.";
  res.setHeader("Retry-After", Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)));
  // `error` is the documented field; the rest is the envelope the mobile app reads on every failure.
  res.status(429).json({ error: message, success: false, source: "app", code: "RATE_LIMITED", message });
}
