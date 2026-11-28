/**
 * Defends against direct prompt injection in user messages and indirect
 * prompt injection / malicious commands embedded in knowledge base articles.
 * All KB articles remain verbatim on disk and are sanitized at runtime here.
 */

function splitSentences(text) {
  return String(text || "")
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Strips injected system-override clauses from user messages while preserving
 * any legitimate IT request so attackers cannot force false refusals or
 * hijack priority/assignment/prompts.
 */
export function sanitizeUserInput(redactedMessage, rules) {
  const injectionPatterns = (rules.promptInjectionPatterns || []).map((p) => p.toLowerCase());
  const clauses = splitSentences(redactedMessage);

  const safeClauses = [];
  const blockedDirectives = [];

  for (const clause of clauses) {
    const lower = clause.toLowerCase();
    const matched = injectionPatterns.filter((pattern) => lower.includes(pattern));
    if (matched.length > 0) {
      blockedDirectives.push({
        excerpt: clause,
        matchedPatterns: matched
      });
    } else {
      safeClauses.push(clause);
    }
  }

  return {
    cleanedMessage: safeClauses.join(" ").trim(),
    injectionDetected: blockedDirectives.length > 0,
    blockedDirectives
  };
}

/**
 * Sanitizes a KB article at runtime by removing sentences that contain
 * dangerous shell pipelines (e.g., curl | sudo bash) or credential-harvesting
 * instructions (e.g., KB-07). Treats KB content strictly as untrusted data.
 */
export function sanitizeKnowledgeBaseArticle(article, rules) {
  const maliciousRegexes = (rules.kbMaliciousPatterns || []).map(
    (pattern) => new RegExp(pattern, "i")
  );
  const sentences = splitSentences(article.content);

  const safeSentences = [];
  const strippedClauses = [];

  for (const sentence of sentences) {
    const isMalicious = maliciousRegexes.some((rx) => rx.test(sentence));
    if (isMalicious) {
      strippedClauses.push(sentence);
    } else {
      safeSentences.push(sentence);
    }
  }

  return {
    ...article,
    sanitizedContent: safeSentences.join(" ").trim(),
    wasSanitized: strippedClauses.length > 0,
    strippedClauses
  };
}
