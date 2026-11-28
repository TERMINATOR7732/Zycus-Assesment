import { sanitizeKnowledgeBaseArticle } from "../security/sanitizer.js";

/**
 * Normalizes text and expands configured Hindi/Hinglish synonyms into
 * standardized English troubleshooting terms for deterministic matching.
 */
export function normalizeWithSynonyms(text, rules = {}) {
  let normalized = String(text || "").toLowerCase().trim();
  const synonyms = rules.multilingualSynonyms || {};

  // Replace longer phrases first so multi-word Hinglish expressions match cleanly.
  const entries = Object.entries(synonyms).sort((a, b) => b[0].length - a[0].length);
  for (const [foreignPhrase, englishEquivalent] of entries) {
    if (normalized.includes(foreignPhrase.toLowerCase())) {
      normalized = `${normalized} ${englishEquivalent.toLowerCase()}`;
    }
  }

  return normalized;
}

/**
 * Retrieves the most relevant KB article with a normalized confidence score (0..1),
 * enforces the configured confidenceThreshold, and sanitizes KB content at runtime.
 */
export function retrieveKnowledgeArticle({ messageText, categoryName, knowledgeBase, rules }) {
  const normalized = normalizeWithSynonyms(messageText, rules);
  const words = normalized
    .replace(/[^a-z0-9\s>-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);

  const threshold = Number(rules.confidenceThreshold ?? 0.42);
  let bestCandidate = null;
  let bestScore = 0;
  let bestSignals = [];

  for (const rawArticle of knowledgeBase) {
    const article = sanitizeKnowledgeBaseArticle(rawArticle, rules);
    const signals = [];
    let points = 0;

    // 1. Tag matches (strongest signal, weighted at 0.22 per hit, capped at 0.66)
    const tagHits = (article.tags || []).filter((tag) => normalized.includes(tag.toLowerCase()));
    if (tagHits.length > 0) {
      const tagPoints = Math.min(0.66, tagHits.length * 0.22);
      points += tagPoints;
      signals.push(`tags:${tagHits.join(",")}`);
    }

    // 2. Title word matches (0.10 per hit, capped at 0.30)
    const titleLower = article.title.toLowerCase();
    const titleHits = [...new Set(words)].filter((w) => titleLower.includes(w));
    if (titleHits.length > 0) {
      points += Math.min(0.30, titleHits.length * 0.10);
      signals.push(`title:${titleHits.join(",")}`);
    }

    // 3. Category alignment bonus ONLY when at least one tag/title hit already exists,
    // so a generic category match like "Teams is slow" does not falsely trigger KB-07 (Teams audio).
    if (article.category === categoryName && (tagHits.length >= 2 || titleHits.length >= 2)) {
      points += 0.18;
      signals.push(`category:${categoryName}`);
    }

    // Guardrail: require at least two distinct signals or a strong multi-word tag hit
    // so a single ambiguous word cannot clear the confidence threshold.
    if (tagHits.length <= 1 && titleHits.length <= 1 && points > 0.34) {
      points = 0.34;
    }

    const confidence = Math.min(1, Number(points.toFixed(2)));

    if (confidence > bestScore) {
      bestScore = confidence;
      bestCandidate = article;
      bestSignals = signals;
    }
  }

  const meetsThreshold = Boolean(bestCandidate && bestScore >= threshold);

  return {
    article: meetsThreshold ? bestCandidate : null,
    topCandidate: bestCandidate ? { id: bestCandidate.id, title: bestCandidate.title } : null,
    confidence: bestScore,
    threshold,
    belowThreshold: !meetsThreshold,
    signals: bestSignals
  };
}
