import { AppError } from '../errors/AppError.js';

const MAX_RATE_LIMIT_BUCKETS = 5000;
const rateLimitBuckets = new Map();

/**
 * Checks a process-local in-memory sliding window rate limit.
 * @param {string} key - Bucket key
 * @param {number} limit - Max allowed requests in the window
 * @param {number} windowSeconds - Size of the window in seconds
 * @param {string} errorMessage - Error message if limit exceeded
 * @param {string} errorCode - Error code if limit exceeded
 */
export async function checkSlidingRateLimit(key, limit, windowSeconds, errorMessage, errorCode) {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const windowStart = now - windowMs;

  if (!rateLimitBuckets.has(key) && rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    for (const [k, entry] of rateLimitBuckets.entries()) {
      if (entry.expiresAt <= now) {
        rateLimitBuckets.delete(k);
      }
    }
    if (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      const oldestKey = rateLimitBuckets.keys().next().value;
      if (oldestKey !== undefined) rateLimitBuckets.delete(oldestKey);
    }
  }

  let bucket = rateLimitBuckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [], expiresAt: now + windowMs };
    rateLimitBuckets.set(key, bucket);
  }

  while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= windowStart) {
    bucket.timestamps.shift();
  }

  if (bucket.timestamps.length >= limit) {
    throw new AppError(errorMessage, 429, errorCode);
  }

  bucket.timestamps.push(now);
  bucket.expiresAt = now + windowMs;
}
