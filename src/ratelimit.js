'use strict';
/** In-memory login rate limiter: max failed attempts per key (IP+email)
 * inside a sliding window.
 * LIMITATION on serverless (Vercel): memory is per-instance and resets on
 * cold start, so this slows credential stuffing but is not a hard global
 * limit. A shared store (e.g. a DB table or Upstash) is the upgrade path
 * if abuse is observed; passwords are scrypt-hashed and seed passwords are
 * required strong in production, which bounds the risk meanwhile. */
function createLoginLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const failures = new Map(); // key -> [timestamps]
  const prune = (key, nowMs) => {
    const list = (failures.get(key) || []).filter(t => nowMs - t < windowMs);
    if (list.length) failures.set(key, list); else failures.delete(key);
    return list;
  };
  return {
    /** {allowed, retryAfterSeconds} for a new attempt. */
    check(key, nowMs = Date.now()) {
      const list = prune(key, nowMs);
      if (list.length < max) return { allowed: true, retryAfterSeconds: 0 };
      return { allowed: false, retryAfterSeconds: Math.ceil((list[0] + windowMs - nowMs) / 1000) };
    },
    recordFailure(key, nowMs = Date.now()) { const list = prune(key, nowMs); list.push(nowMs); failures.set(key, list); },
    recordSuccess(key) { failures.delete(key); },
    _size: () => failures.size,
  };
}
module.exports = { createLoginLimiter };
