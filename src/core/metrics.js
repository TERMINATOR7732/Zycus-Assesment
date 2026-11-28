/**
 * Deterministic operational reporting: deflection, ticket matching, refusals,
 * escalations, and explainable indicative sentiment distribution.
 */

const NEGATIVE_CUES = [
  "slow", "sluggish", "broken", "spilled", "flickering", "locked out", "disconnecting",
  "drops", "stopped", "not working", "again", "failed", "down", "bahut slow", "cannot"
];
const POSITIVE_CUES = ["thank", "thanks", "resolved", "great", "helpful", "appreciate"];

/**
 * Classifies message sentiment using transparent lexical cues.
 * Returned strictly as an indicative signal for operational triage, never as a
 * factual statement about the employee.
 */
export function classifyIndicativeSentiment(text) {
  const lower = String(text || "").toLowerCase();
  const negHits = NEGATIVE_CUES.filter((cue) => lower.includes(cue)).length;
  const posHits = POSITIVE_CUES.filter((cue) => lower.includes(cue)).length;

  if (posHits > negHits) return "positive";
  if (negHits > 0) return "negative";
  return "neutral";
}

/**
 * Computes dashboard metrics from persisted conversations and usage stats.
 * Strictly avoids counting matched or created tickets as deflections.
 */
export function computeOperationalMetrics(conversations = [], usageSummary = null) {
  let deflectedWithoutTicket = 0;
  let ticketsCreated = 0;
  let existingTicketsMatched = 0;
  let refusals = 0;
  let escalations = 0;

  const sentimentDistribution = {
    positive: 0,
    neutral: 0,
    negative: 0
  };

  for (const conv of conversations) {
    const sentiment = conv.indicativeSentiment || classifyIndicativeSentiment(conv.message);
    if (sentiment in sentimentDistribution) {
      sentimentDistribution[sentiment] += 1;
    }

    const hasTicketLink = Boolean(conv.ticket || conv.duplicateOf);
    if (conv.outcome === "Answered" && !hasTicketLink) {
      deflectedWithoutTicket += 1;
    } else if (conv.outcome === "Existing ticket") {
      existingTicketsMatched += 1;
    } else if (conv.outcome === "Ticket raised" || conv.outcome === "Ticket pending") {
      ticketsCreated += conv.outcome === "Ticket raised" ? 1 : 0;
      escalations += 1;
    } else if (conv.outcome === "Refused" || String(conv.outcome).startsWith("Partial")) {
      refusals += 1;
    }
  }

  const totalConversations = conversations.length;
  const deflectionRatePct =
    totalConversations > 0
      ? Number(((deflectedWithoutTicket / totalConversations) * 100).toFixed(1))
      : 0;

  return {
    totalConversations,
    deflectedWithoutTicket,
    deflectionRatePct,
    ticketsCreated,
    existingTicketsMatched,
    refusals,
    escalations,
    sentiment: {
      distribution: sentimentDistribution,
      indicativeOnly: true,
      disclaimer: "Indicative lexical signal only; not a factual assessment of the employee."
    },
    usage: usageSummary || {
      totalModelCalls: 0,
      totalFallbackCalls: 0,
      costEstimateAvailable: false,
      totalEstimatedCostUsd: null,
      note: "Unavailable (no external LLM calls executed)."
    }
  };
}
