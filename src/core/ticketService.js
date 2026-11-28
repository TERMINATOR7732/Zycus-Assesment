import crypto from "node:crypto";
import { createPersistentStore } from "./store.js";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "please", "raise", "open", "create",
  "ticket", "again", "very", "since", "yesterday", "have", "has", "been", "not", "my"
]);

const DEFAULT_TRANSITIONS = {
  Open: ["In Progress", "Resolved", "Closed"],
  "In Progress": ["Resolved", "Closed", "Open"],
  Resolved: ["Closed", "Open"],
  Closed: ["Open"]
};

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

export function buildIdempotencyKey({ userId, category, summary, requestId = null }) {
  const normalizedSummary = String(summary || "").toLowerCase().trim().replace(/\s+/g, " ");
  const seed = `${userId}|${category}|${normalizedSummary}|${requestId || "logical"}`;
  return `idem_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

/**
 * Persistent-backed ticket service with duplicate detection, idempotent
 * timeout recovery, and full ticket lifecycle (Open -> In Progress -> Resolved -> Closed + Reopen).
 */
export function createTicketService(initialTicketsOrOptions = []) {
  const options = Array.isArray(initialTicketsOrOptions)
    ? { initialTickets: initialTicketsOrOptions }
    : initialTicketsOrOptions || {};

  const store =
    options.store ||
    createPersistentStore({ initialTickets: options.initialTickets || [] });

  const transitions = options.transitions || DEFAULT_TRANSITIONS;
  const authorizedAgents = options.authorizedAgents || ["manas.k"];

  let simulatePostCreateTimeout = Boolean(options.simulatePostCreateTimeout);
  let simulateUnrecoverableOutage = Boolean(options.simulateUnrecoverableOutage);

  function setSimulatePostCreateTimeout(enabled) {
    simulatePostCreateTimeout = Boolean(enabled);
  }

  function setSimulateUnrecoverableOutage(enabled) {
    simulateUnrecoverableOutage = Boolean(enabled);
  }

  function assertAuthorizedAgent(agentId, ticketId, actionName) {
    if (!agentId || (Array.isArray(authorizedAgents) && !authorizedAgents.includes(agentId))) {
      store.appendAudit({
        eventType: "TICKET_ACTION_UNAUTHORIZED",
        actor: agentId || "anonymous",
        ticketId,
        details: { action: actionName }
      });
      const err = new Error(`Unauthorized: '${agentId || "unknown"}' is not an authorized support agent.`);
      err.statusCode = 403;
      throw err;
    }
  }

  function getTicketOrThrow(ticketId) {
    const ticket = store.getTickets().find((t) => t.ticketId === ticketId);
    if (!ticket) {
      const err = new Error(`Ticket not found: ${ticketId}`);
      err.statusCode = 404;
      throw err;
    }
    return ticket;
  }

  function assertValidTransition(currentStatus, targetStatus) {
    const allowed = transitions[currentStatus] || [];
    if (!allowed.includes(targetStatus)) {
      const err = new Error(`Invalid status transition: ${currentStatus} -> ${targetStatus}`);
      err.statusCode = 400;
      throw err;
    }
  }

  function findDuplicateOpenTicket({ userId, category, summary, threshold = 0.35 }) {
    const activeTickets = store
      .getTickets(userId)
      .filter((t) => t.status === "Open" || t.status === "In Progress");
    for (const ticket of activeTickets) {
      if (ticket.category !== category) continue;
      const similarity = computeTokenSimilarity(ticket.summary, summary);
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

    const createdAt = new Date().toISOString();
    const created = store.addTicket({
      userId: user,
      category,
      priority,
      summary,
      status: "Open",
      source: "AI Helpdesk Assistant",
      history: [
        {
          timestamp: createdAt,
          actor: user,
          action: "CREATED",
          fromStatus: null,
          toStatus: "Open",
          note: summary
        }
      ],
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

  /**
   * Resolves a ticket (Open or In Progress -> Resolved) with mandatory resolution summary.
   */
  function resolveTicket({ ticketId, agentId, resolutionSummary }) {
    assertAuthorizedAgent(agentId, ticketId, "resolve");

    if (!resolutionSummary || !String(resolutionSummary).trim()) {
      const err = new Error("A non-empty resolution summary is required.");
      err.statusCode = 400;
      throw err;
    }

    const ticket = getTicketOrThrow(ticketId);
    assertValidTransition(ticket.status, "Resolved");

    const cleanSummary = String(resolutionSummary).trim();
    const resolvedAt = new Date().toISOString();
    const previousStatus = ticket.status;
    const history = Array.isArray(ticket.history) ? [...ticket.history] : [];
    history.push({
      timestamp: resolvedAt,
      actor: agentId,
      action: "RESOLVED",
      fromStatus: previousStatus,
      toStatus: "Resolved",
      note: cleanSummary
    });

    const updated = store.updateTicket(ticketId, {
      status: "Resolved",
      resolutionSummary: cleanSummary,
      resolvedBy: agentId,
      resolvedAt,
      history
    });

    store.appendAudit({
      eventType: "TICKET_RESOLVED",
      actor: agentId,
      ticketId,
      details: {
        previousStatus,
        newStatus: "Resolved",
        resolvedBy: agentId,
        resolutionSummary: cleanSummary
      }
    });

    return updated;
  }

  /**
   * Reopens a Resolved (or Closed) ticket back to Open with a mandatory reason.
   */
  function reopenTicket({ ticketId, agentId, reason }) {
    assertAuthorizedAgent(agentId, ticketId, "reopen");

    if (!reason || !String(reason).trim()) {
      const err = new Error("A non-empty reason is required to reopen a ticket.");
      err.statusCode = 400;
      throw err;
    }

    const ticket = getTicketOrThrow(ticketId);
    if (ticket.status !== "Resolved" && ticket.status !== "Closed") {
      const err = new Error(`Only Resolved or Closed tickets can be reopened (current status: ${ticket.status}).`);
      err.statusCode = 400;
      throw err;
    }

    assertValidTransition(ticket.status, "Open");

    const cleanReason = String(reason).trim();
    const reopenedAt = new Date().toISOString();
    const previousStatus = ticket.status;
    const history = Array.isArray(ticket.history) ? [...ticket.history] : [];
    history.push({
      timestamp: reopenedAt,
      actor: agentId,
      action: "REOPENED",
      fromStatus: previousStatus,
      toStatus: "Open",
      note: cleanReason
    });

    const updated = store.updateTicket(ticketId, {
      status: "Open",
      reopenedBy: agentId,
      reopenedAt,
      reopenReason: cleanReason,
      history
    });

    store.appendAudit({
      eventType: "TICKET_REOPENED",
      actor: agentId,
      ticketId,
      details: {
        previousStatus,
        newStatus: "Open",
        agentId,
        timestamp: reopenedAt,
        reason: cleanReason
      }
    });

    return updated;
  }

  /**
   * Transitions ticket status (e.g., Open -> In Progress, Resolved -> Closed).
   * Rejects direct transitions to Resolved without calling resolveTicket().
   */
  function transitionStatus({ ticketId, agentId, status }) {
    assertAuthorizedAgent(agentId, ticketId, `transition:${status}`);

    if (status === "Resolved") {
      const err = new Error("Use the resolve endpoint with a resolution summary to resolve tickets.");
      err.statusCode = 400;
      throw err;
    }

    const ticket = getTicketOrThrow(ticketId);
    assertValidTransition(ticket.status, status);

    const changedAt = new Date().toISOString();
    const previousStatus = ticket.status;
    const history = Array.isArray(ticket.history) ? [...ticket.history] : [];
    history.push({
      timestamp: changedAt,
      actor: agentId,
      action: "STATUS_UPDATED",
      fromStatus: previousStatus,
      toStatus: status,
      note: `Status updated from ${previousStatus} to ${status}`
    });

    const updated = store.updateTicket(ticketId, {
      status,
      updatedAt: changedAt,
      updatedBy: agentId,
      history
    });

    store.appendAudit({
      eventType: "TICKET_STATUS_UPDATED",
      actor: agentId,
      ticketId,
      details: { previousStatus, newStatus: status }
    });

    return updated;
  }

  function listTickets(userId = null) {
    return store.getTickets(userId);
  }

  function updateTicket(ticketId, patch) {
    return store.updateTicket(ticketId, patch);
  }

  return {
    create_ticket,
    resolveTicket,
    reopenTicket,
    transitionStatus,
    findDuplicateOpenTicket,
    lookupByIdempotencyKey,
    listTickets,
    updateTicket,
    setSimulatePostCreateTimeout,
    setSimulateUnrecoverableOutage
  };
}
