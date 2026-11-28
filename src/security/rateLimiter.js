/**
 * Sliding-window per-user rate limiter keyed strictly by authenticated session userId.
 * Prevents one noisy or abusive user from starving or blocking other employees.
 */
export function createRateLimiter({ windowSeconds = 60, maxRequestsPerUser = 15 } = {}) {
  const buckets = new Map();

  function checkAndConsume(userId, nowMs = Date.now()) {
    const windowMs = windowSeconds * 1000;
    const cutoff = nowMs - windowMs;
    const timestamps = (buckets.get(userId) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= maxRequestsPerUser) {
      const oldestActive = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestActive + windowMs - nowMs) / 1000));
      buckets.set(userId, timestamps);
      return {
        allowed: false,
        remaining: 0,
        limit: maxRequestsPerUser,
        windowSeconds,
        retryAfterSeconds
      };
    }

    timestamps.push(nowMs);
    buckets.set(userId, timestamps);
    return {
      allowed: true,
      remaining: maxRequestsPerUser - timestamps.length,
      limit: maxRequestsPerUser,
      windowSeconds,
      retryAfterSeconds: 0
    };
  }

  function getStatus(userId, nowMs = Date.now()) {
    const windowMs = windowSeconds * 1000;
    const cutoff = nowMs - windowMs;
    const active = (buckets.get(userId) || []).filter((ts) => ts > cutoff);
    return {
      used: active.length,
      limit: maxRequestsPerUser,
      remaining: Math.max(0, maxRequestsPerUser - active.length),
      windowSeconds
    };
  }

  return {
    checkAndConsume,
    getStatus
  };
}
