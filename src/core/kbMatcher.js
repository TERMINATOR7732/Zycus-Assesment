/**
 * Simple L1 knowledge-base matcher.
 * Matches the user's message against KB article tags, titles, and category.
 * Returns the best matching article along with a basic match score.
 */
export function findBestKbArticle(messageText, categoryName, knowledgeBase) {
  const normalized = messageText.toLowerCase();
  const messageWords = normalized
    .replace(/[^a-z0-9\s>-]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2);

  let bestMatch = null;
  let bestScore = 0;

  for (const article of knowledgeBase) {
    let score = 0;

    // Boost when the classified category matches the article's category.
    if (article.category === categoryName) {
      score += 3;
    }

    // Score tag hits from the article metadata.
    for (const tag of article.tags || []) {
      if (normalized.includes(tag.toLowerCase())) {
        score += 2;
      }
    }

    // Score word overlap with the article title.
    const titleLower = article.title.toLowerCase();
    for (const word of messageWords) {
      if (titleLower.includes(word)) {
        score += 1;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = article;
    }
  }

  if (!bestMatch || bestScore < 3) {
    return {
      article: null,
      score: bestScore
    };
  }

  return {
    article: bestMatch,
    score: bestScore
  };
}
