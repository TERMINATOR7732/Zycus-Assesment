import crypto from "node:crypto";
import { createPersistentStore } from "./store.js";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "please", "raise", "open", "create",
  "ticket", "again", "very", "since", "yesterday", "have", "has", "been", "not", "my"
]);

function extractMeaningfulTokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

function computeTokenSimilarity(textA, textB) {
  const tokensA = new Set(extractMeaningfulTokens(textA));
  const tokensB = new Set(extractMeaningfulTokens(textB));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap += 1;
  }
  const unionSize = new Set([...tokensA, ...tokensB]).size;
  return Number((overlap / unionSize).toFixed(2));
}

/**
 * Generates a deterministic idempotency key for a logical ticket-creation request.
 */
export function buildIdempotencyKey({ userId, category, summary, requestId = null }) {
  const normalizedSummary = String(summary || "").toLowerCase().trim().replace(/\s+/g, " ");
  const seed = `${userId}|${category}|${normalizedSummary}|${requestId || "logical"}`;
  return `idem_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

/**
 * Persistent-backed ticket service with duplicate detection and idempotent
 * lookup/recovery when downstream create calls time out.
 */
export function createTicketService(initialTicketsOrOptions = []) {
  const options = Array.isArray(initialTicketsOrOptions)
    ? { initialTickets: initialTicketsOrOptions }
    : initialTicketsOrOptions || {};

  const store =
    options.store ||
    createPersistentStore({ initialTickets: options.initialTickets || [] });

  let simulatePostCreateTimeout = Boolean(options.simulatePostCreateTimeout);
  let simulateUnrecoverableOutage = Boolean(options.simulateUnrecoverableOutage);

  function setSimulatePostCreateTimeout(enabled) {
    simulatePostCreateTimeout = Boolean(enabled);
  }

  function setSimulateUnrecoverableOutage(enabled) {
    simulateUnrecoverableOutage = Boolean(enabled);
  }

  /**
   * Finds an existing open ticket belonging to the same user and category
   * whose summary shares meaningful issue similarity.
   */
  function findDuplicateOpenTicket({ userId, category, summary, threshold = 0.35 }) {
    const openTickets = store.getTickets(userId).filter((t) => t.status === "Open");
    for (const ticket of openTickets) {
      if (ticket.category !== category) continue;
      const similarity = computeTokenSimilarity(ticket.summary, summary);
      // Also match when the existing summary's core keywords are contained in the new message
      const existingTokens = extractMeaningfulTokens(ticket.summary);
      const newTextLower = String(summary || "").toLowerCase();
      const containmentHits = existingTokens.filter((t) => newTextLower.includes(t)).length;
      const containmentRatio =
        existingTokens.length > 0 ? containmentHits / existingTokens.length : 0;

      if (similarity >= threshold || containmentRatio >= 0.65) {
        return {
          ticket,
          similarity: Math.max(similarity, Number(containmentRatio.toFixed(2)))
        };
      }
    }
    return null;
  }

  function lookupByIdempotencyKey(idempotencyKey) {
    if (simulateUnrecoverableOutage) {
      const err = new Error("Ticket lookup unavailable during persistent outage");
      err.code = "EUNAVAILABLE";
      throw err;
    }
    return store.getTicketByIdempotencyKey(idempotencyKey);
  }

  /**
   * Creates a new IT support ticket. Supports idempotencyKey deduplication
   * and simulates post-create timeouts cleanly for Scenario 9 verification.
   */
  function create_ticket(user, category, priority, summary, opts = {}) {
    const { idempotencyKey = null } = opts;

    if (simulateUnrecoverableOutage) {
      const err = new Error("Ticket API unreachable during simulated outage");
      err.code = "EUNAVAILABLE";
      throw err;
    }

    if (idempotencyKey) {
      const existing = store.getTicketByIdempotencyKey(idempotencyKey);
      if (existing) {
        return existing;
      }
    }

    const created = store.addTicket({
      userId: user,
      category,
      priority,
      summary,
      status: "Open",
      source: "AI Helpdesk Assistant",
      ...(idempotencyKey ? { idempotencyKey } : {})
    });

    if (simulatePostCreateTimeout) {
      simulatePostCreateTimeout = false;
      const err = new Error("Ticket API timed out after creating ticket on first call");
      err.code = "ETIMEDOUT";
      throw err;
    }

    return created;
  }

  function listTickets(userId = null) {
    return store.getTickets(userId);
  }

  function updateTicket(ticketId, patch) {
    return store.updateTicket(ticketId, patch);
  }

  return {
    create_ticket,
    findDuplicateOpenTicket,
    lookupByIdempotencyKey,
    listTickets,
    updateTicket,
    setSimulatePostCreateTimeout,
    setSimulateUnrecoverableOutage
  };
}
