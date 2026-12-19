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

/** Requests for a signed upload URL, per IP. Cheap for this server, but each one reserves a Storage path. */
export const uploadRateLimit = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.AI_RATE_LIMIT_PER_MINUTE) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooMany("Too many uploads in a short time. Wait a minute and try again."),
});

/**
 * At most 10 requests a minute per client ID (per IP if there is none), counted in Redis so the
 * limit holds across server instances and restarts. Each `prefix` is its own counter.
 * Fails open: without Redis, or if Redis cannot be reached, the request goes ahead.
 */
function perClientRateLimit(prefix: string) {
  /** Null when Redis is not configured: the per-client limit is then skipped. */
  const limiter = redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "1 m"),
        prefix,
        // If Redis has not answered by then, the request is let through.
        timeout: 2_000,
      })
    : null;

  return (req: Request, res: Response, next: NextFunction) => enforce(limiter, req, res, next);
}

/** The expensive plan routes: everything that calls Gemini, plus /generate. */
export const clientAiRateLimit = perClientRateLimit("ratelimit:ai");
/** Requests for a signed upload URL. */
export const clientUploadRateLimit = perClientRateLimit("ratelimit:upload");

async function enforce(limiter: Ratelimit | null, req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!limiter) {
    next();
    return;
  }

  let result;
  try {
    result = await limiter.limit(req.get("x-client-id")?.trim() || req.ip || "unknown");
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
