/**
 * Simple in-memory rate limiter for auth endpoints.
 * For production at scale, replace with Redis.
 *
 * Development: very high limits so local testing is not blocked.
 * Production: sensible limits to reduce brute-force risk.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

const isDev =
  process.env.NODE_ENV === "development" ||
  process.env.DISABLE_RATE_LIMIT === "true";

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterMs: number } {
  // Skip / almost unlimited in development
  if (isDev) {
    return { allowed: true, remaining: 9999, retryAfterMs: 0 };
  }

  const now = Date.now();
  let bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }

  bucket.count += 1;

  if (bucket.count > limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(0, bucket.resetAt - now),
    };
  }

  return {
    allowed: true,
    remaining: limit - bucket.count,
    retryAfterMs: 0,
  };
}

/** Clear all buckets (useful after deploy / tests) */
export function clearRateLimits(): void {
  buckets.clear();
}

/** Clean old buckets periodically */
if (typeof setInterval !== "undefined") {
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) {
      if (b.resetAt <= now) buckets.delete(k);
    }
  }, 60_000);
}
