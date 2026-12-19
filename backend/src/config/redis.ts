import { Redis } from "@upstash/redis";

const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

if (!url || !token) {
  console.warn(
    "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set: caching and per-client rate limiting are switched off.",
  );
}

/** Null when Redis is not configured; everything that uses it must then carry on without it. */
export const redis: Redis | null =
  url && token
    ? new Redis({
        url,
        token,
        // Redis is an optimisation here, so a slow or unreachable Redis must cost a request very
        // little: one quick retry and a hard deadline, instead of the default five backed-off retries.
        retry: { retries: 1, backoff: () => 150 },
        signal: () => AbortSignal.timeout(2_000),
      })
    : null;

function logFailure(operation: string, key: string, err: unknown): void {
  console.warn(`Redis ${operation} failed for ${key}:`, err instanceof Error ? err.message : err);
}

/** The cached value, or null on a miss, when Redis is off, or when Redis fails. Never throws. */
export async function cacheGet<T>(key: string): Promise<T | null> {
  if (!redis) return null;
  try {
    return await redis.get<T>(key);
  } catch (err) {
    logFailure("GET", key, err);
    return null;
  }
}

/** Stores a JSON-serialisable value for `ttlSeconds`. Never throws. */
export async function cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(key, value, { ex: ttlSeconds });
  } catch (err) {
    logFailure("SET", key, err);
  }
}

/** Removes keys. Never throws. */
export async function cacheDel(...keys: string[]): Promise<void> {
  if (!redis || keys.length === 0) return;
  try {
    await redis.del(...keys);
  } catch (err) {
    logFailure("DEL", keys.join(", "), err);
  }
}
