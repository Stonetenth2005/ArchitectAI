/**
 * Run by infra.eval.ts in a separate process, with Redis either not configured or pointed at an
 * address nothing listens on. Prints one line of JSON describing how the server's Redis-backed
 * parts behaved. Does not load .env: the parent decides every variable.
 */
import type { NextFunction, Request, Response } from "express";

const { redis, cacheGet, cacheSet, cacheDel } = await import("../src/config/redis.js");
const { clientAiRateLimit } = await import("../src/middleware/rateLimit.middleware.js");
const { voiceQueue, queueEnabled } = await import("../src/config/queue.js");
const { supabaseAdmin } = await import("../src/config/storage.js");

const startedAt = Date.now();
let threw = false;
let cached: unknown = "unset";
try {
  await cacheSet("eval:fail-open", { a: 1 }, 5);
  cached = await cacheGet("eval:fail-open");
  await cacheDel("eval:fail-open");
} catch {
  threw = true;
}
const cacheMs = Date.now() - startedAt;

let nextCalled = false;
let statusSent: number | null = null;
const req = { get: () => "eval-fail-open", ip: "127.0.0.1" } as unknown as Request;
const res = {
  setHeader: () => res,
  status: (code: number) => {
    statusSent = code;
    return res;
  },
  json: () => res,
} as unknown as Response;
const next: NextFunction = () => {
  nextCalled = true;
};
const limiterStartedAt = Date.now();
await clientAiRateLimit(req, res, next);

console.log(
  JSON.stringify({
    redisConfigured: redis !== null,
    cacheThrew: threw,
    cached,
    cacheMs,
    nextCalled,
    statusSent,
    limiterMs: Date.now() - limiterStartedAt,
    queueEnabled,
    queueIsNull: voiceQueue === null,
    storageIsNull: supabaseAdmin === null,
  }),
);
process.exit(0);
