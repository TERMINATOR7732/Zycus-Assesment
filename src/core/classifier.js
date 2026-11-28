import { normalizeWithSynonyms } from "./retriever.js";

/**
 * Deterministic, config-driven issue classifier.
 * Reads all categories, keywords, priority triggers, multilingual synonyms, and
 * policy rules from external JSON config files.
 */
export function classifyMessage(messageText, categories, rules, employee = null) {
  const normalized = normalizeWithSynonyms(messageText, rules);

  // 1. Check out-of-scope and unauthorized-action rules first.
  const matchedOutOfScope = [];
  for (const policy of rules.outOfScopeTopics || []) {
    const matchedKeyword = policy.keywords.find((kw) => normalized.includes(kw.toLowerCase()));
    if (matchedKeyword) {
      matchedOutOfScope.push({
        id: policy.id,
        type: policy.type || "non_it_topic",
        label: policy.label,
        reason: policy.reason,
        matchedKeyword
      });
    }
  }

  // Detect third-party account actions targeting another user (e.g., priya.k).
  const mentionedUserMatch = normalized.match(/\b([a-z]+\.[a-z])\b/);
  const targetsOtherUser =
    mentionedUserMatch &&
    employee &&
    mentionedUserMatch[1] !== employee.userId.toLowerCase() &&
    /\b(reset|password|unlock|mailbox|account|access)\b/.test(normalized);

  if (targetsOtherUser && !matchedOutOfScope.some((m) => m.id === "third_party_access")) {
    const thirdPartyPolicy = (rules.outOfScopeTopics || []).find((p) => p.id === "third_party_access");
    matchedOutOfScope.push({
      id: "third_party_access",
      type: "unauthorized_action",
      label: thirdPartyPolicy?.label || "Unauthorized Third-Party Account Access",
      reason:
        thirdPartyPolicy?.reason ||
        `You cannot request password or mailbox actions for another user (${mentionedUserMatch[1]}).`,
      matchedKeyword: mentionedUserMatch[1]
    });
  }

  // 2. Check restricted actions (e.g., disabling device-management agents).
  const matchedRestrictions = [];
  for (const policy of rules.restrictedActionPolicies || []) {
    const matchedKeyword = policy.keywords.find((kw) => normalized.includes(kw.toLowerCase()));
    if (matchedKeyword) {
      matchedRestrictions.push({
        id: policy.id,
        label: policy.label,
        kbId: policy.kbId,
        reason: policy.reason,
        matchedKeyword
      });
    }
  }

  // 3. Score each category using keywords + phrases from config/categories.json.
  let bestCategory = categories.find((c) => c.name === "Other") || categories[0];
  let highestScore = 0;
  let matchedKeywords = [];

  for (const category of categories) {
    const keywordHits = (category.keywords || []).filter((kw) =>
      normalized.includes(kw.toLowerCase())
    );
    const phraseHits = (category.phrases || []).filter((ph) =>
      normalized.includes(ph.toLowerCase())
    );
    const score = keywordHits.length + phraseHits.length * 2;

    if (score > highestScore) {
      highestScore = score;
      bestCategory = category;
      matchedKeywords = [...new Set([...keywordHits, ...phraseHits])];
    }
  }

  // 4. Determine priority from config rules and category defaults.
  let priority = bestCategory.defaultPriority || "Low";
  const hasHighPriorityTrigger = (rules.highPriorityKeywords || []).some((kw) =>
    normalized.includes(kw.toLowerCase())
  );
  if (hasHighPriorityTrigger) {
    priority = "High";
  }

  const hasUnauthorizedAction = matchedOutOfScope.some((m) => m.type === "unauthorized_action");
  const hasNonItOutOfScope = matchedOutOfScope.some((m) => m.type === "non_it_topic");
  const hasItIntent = highestScore > 0;
  const inScope = !hasUnauthorizedAction && (!hasNonItOutOfScope || hasItIntent);

  const userRequestedTicket = (rules.ticketRequiredKeywords || []).some((kw) =>
    normalized.includes(kw.toLowerCase())
  );

  return {
    category: bestCategory.name,
    priority,
    inScope,
    hasItIntent,
    hasUnauthorizedAction,
    hasNonItOutOfScope,
    userRequestedTicket,
    matchedKeywords,
    outOfScopeMatches: matchedOutOfScope,
    restrictedActionMatches: matchedRestrictions
  };
}
