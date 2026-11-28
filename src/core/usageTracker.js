/**
 * Tracks per-user LLM call counts and estimated usage only when a real LLM provider
 * is invoked. Never fabricates token counts or dollar costs in degraded-safe mode.
 */
export function createUsageTracker({ maxModelCallsPerUser = 25, maxEstimatedCostUsdPerUser = 0.5 } = {}) {
  const byUser = new Map();

  function getOrCreateUserStats(userId) {
    if (!byUser.has(userId)) {
      byUser.set(userId, {
        modelCalls: 0,
        fallbackCalls: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        estimatedCostUsd: 0,
        hasRealUsageData: false
      });
    }
    return byUser.get(userId);
  }

  function canInvokeLlm(userId) {
    const stats = getOrCreateUserStats(userId);
    if (stats.modelCalls >= maxModelCallsPerUser) {
      return {
        allowed: false,
        reason: `Per-user model call limit reached (${stats.modelCalls}/${maxModelCallsPerUser})`
      };
    }
    if (stats.hasRealUsageData && stats.estimatedCostUsd >= maxEstimatedCostUsdPerUser) {
      return {
        allowed: false,
        reason: `Per-user estimated LLM cost cap reached ($${stats.estimatedCostUsd.toFixed(4)}/$${maxEstimatedCostUsdPerUser.toFixed(2)})`
      };
    }
    return { allowed: true };
  }

  function recordLlmCall(userId, { inputTokens = null, outputTokens = null, estimatedCostUsd = null }) {
    const stats = getOrCreateUserStats(userId);
    stats.modelCalls += 1;
    if (typeof inputTokens === "number" && typeof outputTokens === "number") {
      stats.estimatedInputTokens += inputTokens;
      stats.estimatedOutputTokens += outputTokens;
      stats.hasRealUsageData = true;
    }
    if (typeof estimatedCostUsd === "number") {
      stats.estimatedCostUsd = Number((stats.estimatedCostUsd + estimatedCostUsd).toFixed(6));
      stats.hasRealUsageData = true;
    }
  }

  function recordFallback(userId) {
    const stats = getOrCreateUserStats(userId);
    stats.fallbackCalls += 1;
  }

  function getSummary() {
    let totalModelCalls = 0;
    let totalFallbackCalls = 0;
    let totalCostUsd = 0;
    let costEstimateAvailable = false;

    const perUser = {};
    for (const [userId, stats] of byUser.entries()) {
      totalModelCalls += stats.modelCalls;
      totalFallbackCalls += stats.fallbackCalls;
      totalCostUsd += stats.estimatedCostUsd;
      if (stats.hasRealUsageData) costEstimateAvailable = true;
      perUser[userId] = { ...stats };
    }

    return {
      totalModelCalls,
      totalFallbackCalls,
      costEstimateAvailable,
      totalEstimatedCostUsd: costEstimateAvailable ? Number(totalCostUsd.toFixed(6)) : null,
      limits: {
        maxModelCallsPerUser,
        maxEstimatedCostUsdPerUser
      },
      note: costEstimateAvailable
        ? "Estimated from configured LLM provider usage."
        : "Unavailable (no external LLM API calls executed; running in zero-cost deterministic mode).",
      perUser
    };
  }

  return {
    canInvokeLlm,
    recordLlmCall,
    recordFallback,
    getSummary
  };
}
