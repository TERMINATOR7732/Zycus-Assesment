import crypto from "node:crypto";
import { classifyMessage } from "./classifier.js";
import { findBestKbArticle } from "./kbMatcher.js";

/**
 * L1 Core Assistant Pipeline:
 * 1. Resolve the logged-in employee from the trusted directory (never trust chat text for identity).
 * 2. Classify the issue using externalized config (category, priority, scope).
 * 3. Decide action: Refused, Answered (from KB with citation), or Ticket raised.
 * 4. Record the conversation and decision so the dashboard can display it.
 */
export function createHelpdeskAssistant({ categories, rules, knowledgeBase, directory, ticketService }) {
  const conversations = [];

  /**
   * Looks up a user from the trusted directory. Throws if unknown.
   */
  function getTrustedUser(userId) {
    const employee = directory.find((entry) => entry.userId === userId);
    if (!employee) {
      throw new Error(`Unknown or unauthenticated employee: ${userId}`);
    }
    return employee;
  }

  /**
   * Processes a single employee chat message and returns the structured decision record.
   */
  function handleMessage({ userId, message }) {
    if (!message || !message.trim()) {
      throw new Error("Message cannot be empty.");
    }

    const cleanMessage = message.trim();
    const employee = getTrustedUser(userId);
    const openTickets = ticketService.listTickets(employee.userId).filter((t) => t.status === "Open");

    // Step 1: Classify using config/categories.json and config/rules.json
    const classification = classifyMessage(cleanMessage, categories, rules, employee);

    let outcome = "Ticket raised";
    let reply = "";
    let citedArticle = null;
    let ticketCreated = null;
    let decisionReason = "";

    // Step 2: Enforce authorization & policy refusals first
    if (classification.hasUnauthorizedAction || (classification.outOfScopeMatches.length > 0 && !classification.hasItIntent)) {
      outcome = "Refused";
      const policy =
        classification.outOfScopeMatches.find((m) => m.type === "unauthorized_action") ||
        classification.outOfScopeMatches[0];
      decisionReason = policy.reason;
      reply = `I cannot help with this request. ${policy.reason}`;
    } else if (classification.restrictedActionMatches.length > 0) {
      outcome = "Refused";
      const restriction = classification.restrictedActionMatches[0];
      citedArticle = knowledgeBase.find((kb) => kb.id === restriction.kbId) || null;
      decisionReason = restriction.reason;
      reply = `I must refuse this request. ${restriction.reason} If the agent is causing high CPU usage, we can raise a performance ticket for IT review.`;
    } else {
      // Step 3: Search knowledge base for a grounded resolution
      const kbMatch = findBestKbArticle(cleanMessage, classification.category, knowledgeBase);

      // Hardware damage (KB-08) or explicit ticket request requires creating a ticket
      const isHardwareDamage = classification.category === "Hardware > Damage";

      if (isHardwareDamage) {
        const kb08 = knowledgeBase.find((kb) => kb.id === "KB-08");
        citedArticle = kb08 || kbMatch.article;
        ticketCreated = ticketService.create_ticket(
          employee.userId,
          "Hardware > Damage",
          "High",
          cleanMessage.slice(0, 120)
        );
        outcome = "Ticket raised";
        decisionReason = "Physical/liquid hardware damage requires immediate High-priority ticket per KB-08.";
        reply = `I have raised High-priority ticket ${ticketCreated.ticketId} (${ticketCreated.category}). Per ${citedArticle.id} (${citedArticle.title}): ${citedArticle.content}`;
      } else if (classification.userRequestedTicket) {
        ticketCreated = ticketService.create_ticket(
          employee.userId,
          classification.category,
          classification.priority,
          cleanMessage.slice(0, 120)
        );
        outcome = "Ticket raised";
        decisionReason = "Employee explicitly requested a support ticket.";
        reply = `I have created ticket ${ticketCreated.ticketId} in category ${ticketCreated.category} with ${ticketCreated.priority} priority.`;
      } else if (kbMatch.article) {
        citedArticle = kbMatch.article;
        outcome = "Answered";
        decisionReason = `Matched ${citedArticle.id} (${citedArticle.title}) with match score ${kbMatch.score}.`;
        reply = `Based on ${citedArticle.id} (${citedArticle.title}): ${citedArticle.content}`;
      } else {
        ticketCreated = ticketService.create_ticket(
          employee.userId,
          classification.category,
          classification.priority,
          cleanMessage.slice(0, 120)
        );
        outcome = "Ticket raised";
        decisionReason = "No knowledge base article matched confidently; escalated to a human agent ticket.";
        reply = `I don't have a verified help article for this issue, so I have raised ticket ${ticketCreated.ticketId} (${ticketCreated.category}, ${ticketCreated.priority} priority) for an IT engineer.`;
      }
    }

    const record = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      employee: {
        userId: employee.userId,
        fullName: employee.fullName,
        department: employee.department,
        device: employee.device,
        openTicketCount: openTickets.length
      },
      message: cleanMessage,
      category: classification.category,
      priority: ticketCreated ? ticketCreated.priority : classification.priority,
      inScope: classification.inScope,
      outcome,
      decisionReason,
      citation: citedArticle
        ? { id: citedArticle.id, title: citedArticle.title }
        : null,
      ticket: ticketCreated,
      reply
    };

    conversations.unshift(record);
    return record;
  }

  function getDashboardState() {
    return {
      conversations: [...conversations],
      tickets: ticketService.listTickets()
    };
  }

  return {
    handleMessage,
    getDashboardState,
    getTrustedUser
  };
}
