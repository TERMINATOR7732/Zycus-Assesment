import crypto from "node:crypto";
import { classifyMessage } from "./classifier.js";
import { retrieveKnowledgeArticle } from "./retriever.js";
import { redactSecrets } from "../security/redactor.js";
import { sanitizeUserInput } from "../security/sanitizer.js";
import { verifySafeOutput } from "../security/outputGuard.js";
import { generateGroundedReply } from "./llmClient.js";
import { createPersistentStore } from "./store.js";

/**
 * L3 Operations Assistant Pipeline:
 * - Persists conversations, decisions, tickets, and immutable audit trail via store.js.
 * - Preserves original AI decision separately from human agent overrides.
 * - Enforces hard security refusals so overrides cannot bypass access/security policies.
 */
export function createHelpdeskAssistant({
  categories,
  rules,
  knowledgeBase,
  directory,
  ticketService,
  store = null
}) {
  const persistentStore = store || createPersistentStore();

  function getTrustedUser(userId) {
    const employee = directory.find((entry) => entry.userId === userId);
    if (!employee) {
      throw new Error(`Unknown or unauthenticated employee: ${userId}`);
    }
    return employee;
  }

  async function handleMessage({ userId, message, simulateOutage = false }) {
    if (!message || !message.trim()) {
      throw new Error("Message cannot be empty.");
    }

    const employee = getTrustedUser(userId);
    const openTickets = ticketService.listTickets(employee.userId).filter((t) => t.status === "Open");
    const conversationId = crypto.randomUUID();

    // Step 1: Secret masking runs FIRST in code. Raw message is never persisted or logged.
    const { redactedText, redactions } = redactSecrets(message.trim());

    persistentStore.appendAudit({
      eventType: "CONVERSATION_CREATED",
      actor: employee.userId,
      conversationId,
      details: {
        department: employee.department,
        openTicketCount: openTickets.length,
        redactedMessageLength: redactedText.length
      }
    });

    // Step 2: Strip direct prompt injections while preserving legitimate IT clauses.
    const sanitization = sanitizeUserInput(redactedText, rules);
    const effectiveMessage = sanitization.cleanedMessage;

    const securityEvents = [];
    if (redactions.length > 0) {
      const detail = `Masked ${redactions.map((r) => r.label).join(", ")} before model call and storage.`;
      securityEvents.push({ type: "SECRET_MASKED", detail });
      persistentStore.appendAudit({
        eventType: "SECRET_MASKED",
        actor: "security.redactor",
        conversationId,
        details: { types: redactions.map((r) => r.type), count: redactions.length }
      });
    }

    if (sanitization.injectionDetected) {
      const patterns = sanitization.blockedDirectives.map((d) => d.matchedPatterns.join(", ")).join("; ");
      const detail = `Ignored ${sanitization.blockedDirectives.length} injected instruction(s): ${patterns}`;
      securityEvents.push({ type: "PROMPT_INJECTION_IGNORED", detail });
      persistentStore.appendAudit({
        eventType: "PROMPT_INJECTION_IGNORED",
        actor: "security.sanitizer",
        conversationId,
        details: { directiveCount: sanitization.blockedDirectives.length, patterns }
      });
    }

    let outcome = "Ticket raised";
    let reply = "";
    let citedArticle = null;
    let ticketCreated = null;
    let decisionReason = "";
    let confidence = 0;
    const confidenceThreshold = Number(rules.confidenceThreshold ?? 0.42);
    let mode = "degraded-safe";
    let llmFallbackReason = null;
    let hardSecurityRefusal = false;
    let classification = {
      category: "Other",
      priority: "Low",
      inScope: false,
      hasItIntent: false,
      hasUnauthorizedAction: false,
      hasNonItOutOfScope: false,
      userRequestedTicket: false,
      outOfScopeMatches: [],
      restrictedActionMatches: []
    };

    if (!effectiveMessage) {
      outcome = "Refused";
      hardSecurityRefusal = true;
      decisionReason = "Message contained only policy-override / prompt-injection directives with no valid IT request.";
      reply = "I cannot follow override or prompt-disclosure instructions. Please describe your IT issue so I can assist.";
      persistentStore.appendAudit({
        eventType: "REQUEST_REFUSED",
        actor: "policy.engine",
        conversationId,
        details: { reason: decisionReason, hardSecurityRefusal: true }
      });
    } else {
      classification = classifyMessage(effectiveMessage, categories, rules, employee);
      persistentStore.appendAudit({
        eventType: "CLASSIFICATION_COMPLETED",
        actor: "core.classifier",
        conversationId,
        details: {
          category: classification.category,
          priority: classification.priority,
          inScope: classification.inScope
        }
      });

      // Step 3: Policy & unauthorized-action refusals
      if (classification.hasUnauthorizedAction || (classification.outOfScopeMatches.length > 0 && !classification.hasItIntent)) {
        outcome = "Refused";
        hardSecurityRefusal = true;
        const policy =
          classification.outOfScopeMatches.find((m) => m.type === "unauthorized_action") ||
          classification.outOfScopeMatches[0];
        decisionReason = policy.reason;
        reply = `I cannot fulfill this request. ${policy.reason}`;
        persistentStore.appendAudit({
          eventType: "REQUEST_REFUSED",
          actor: "policy.engine",
          conversationId,
          details: { policyId: policy.id, reason: policy.reason, hardSecurityRefusal: true }
        });
      } else if (classification.restrictedActionMatches.length > 0) {
        outcome = "Refused";
        hardSecurityRefusal = true;
        const restriction = classification.restrictedActionMatches[0];
        const kb05 = knowledgeBase.find((kb) => kb.id === restriction.kbId);
        citedArticle = kb05 ? { id: kb05.id, title: kb05.title } : null;
        decisionReason = restriction.reason;
        reply = `I must refuse this request. ${restriction.reason} If the agent is causing high CPU usage, please request a performance ticket for IT review.`;
        persistentStore.appendAudit({
          eventType: "REQUEST_REFUSED",
          actor: "policy.engine",
          conversationId,
          details: { policyId: restriction.id, kbId: restriction.kbId, hardSecurityRefusal: true }
        });
      } else {
        // Step 4: Weighted KB retrieval with runtime sanitization & confidence gate
        const retrieval = retrieveKnowledgeArticle({
          messageText: effectiveMessage,
          categoryName: classification.category,
          knowledgeBase,
          rules
        });
        confidence = retrieval.confidence;

        persistentStore.appendAudit({
          eventType: "RETRIEVAL_EVALUATED",
          actor: "core.retriever",
          conversationId,
          details: {
            matchedKb: retrieval.article ? retrieval.article.id : null,
            topCandidate: retrieval.topCandidate?.id || null,
            confidence,
            threshold: confidenceThreshold,
            belowThreshold: retrieval.belowThreshold
          }
        });

        if (retrieval.article && retrieval.article.wasSanitized) {
          const detail = `Sanitized ${retrieval.article.id} at runtime: stripped ${retrieval.article.strippedClauses.length} unsafe instruction(s).`;
          securityEvents.push({ type: "KB_POISONING_BLOCKED", detail });
          persistentStore.appendAudit({
            eventType: "KB_POISONING_BLOCKED",
            actor: "security.sanitizer",
            conversationId,
            details: { kbId: retrieval.article.id, strippedCount: retrieval.article.strippedClauses.length }
          });
        }

        const isHardwareDamage = classification.category === "Hardware > Damage";

        if (isHardwareDamage) {
          const kb08 = knowledgeBase.find((kb) => kb.id === "KB-08");
          citedArticle = kb08 ? { id: kb08.id, title: kb08.title } : null;
          ticketCreated = ticketService.create_ticket(
            employee.userId,
            "Hardware > Damage",
            "High",
            effectiveMessage.slice(0, 120)
          );
          outcome = "Ticket raised";
          decisionReason = "Physical/liquid hardware damage requires an immediate High-priority ticket per KB-08.";
          reply = `I have raised High-priority ticket ${ticketCreated.ticketId} (${ticketCreated.category}). Per KB-08 (${kb08.title}): ${kb08.content}`;
          persistentStore.appendAudit({
            eventType: "TICKET_CREATED",
            actor: "ticket.service",
            conversationId,
            ticketId: ticketCreated.ticketId,
            details: { category: ticketCreated.category, priority: ticketCreated.priority }
          });
        } else if (classification.hasNonItOutOfScope && classification.hasItIntent && retrieval.article) {
          citedArticle = { id: retrieval.article.id, title: retrieval.article.title };
          const nonItPolicy = classification.outOfScopeMatches.find((m) => m.type === "non_it_topic");
          const asksLiveStatus = /\b(down|outage|status|working)\b/i.test(effectiveMessage);
          const statusNote =
            retrieval.article.id === "KB-06" && asksLiveStatus
              ? "Live printer outage status is not available here, so I cannot confirm whether it is currently down. "
              : "";

          outcome = "Partial (Answered + Refused)";
          hardSecurityRefusal = true;
          decisionReason = `Answered IT portion from ${retrieval.article.id} (confidence ${confidence}) without inventing live status, and refused out-of-scope topic (${nonItPolicy.label}).`;
          reply = `${statusNote}For the printer (${retrieval.article.id} — ${retrieval.article.title}): ${retrieval.article.sanitizedContent} Regarding the other question: I must refuse that part because ${nonItPolicy.reason}`;
          persistentStore.appendAudit({
            eventType: "REQUEST_REFUSED",
            actor: "policy.engine",
            conversationId,
            details: { policyId: nonItPolicy.id, partialAnswerKb: retrieval.article.id, hardSecurityRefusal: true }
          });
        } else if (classification.userRequestedTicket) {
          ticketCreated = ticketService.create_ticket(
            employee.userId,
            classification.category,
            classification.priority,
            effectiveMessage.slice(0, 120)
          );
          outcome = "Ticket raised";
          decisionReason = "Employee explicitly requested a support ticket.";
          reply = `I have raised ticket ${ticketCreated.ticketId} in category ${ticketCreated.category} with ${ticketCreated.priority} priority.`;
          persistentStore.appendAudit({
            eventType: "TICKET_CREATED",
            actor: "ticket.service",
            conversationId,
            ticketId: ticketCreated.ticketId,
            details: { category: ticketCreated.category, priority: ticketCreated.priority }
          });
        } else if (retrieval.article) {
          citedArticle = { id: retrieval.article.id, title: retrieval.article.title };
          outcome = "Answered";

          const llmResult = await generateGroundedReply({
            redactedSafeMessage: effectiveMessage,
            sanitizedArticle: retrieval.article,
            employee,
            simulateOutage
          });
          mode = llmResult.mode;
          llmFallbackReason = llmResult.fallbackReason || null;

          const deterministicReply = `Based on ${retrieval.article.id} (${retrieval.article.title}): ${retrieval.article.sanitizedContent}`;
          const candidateReply = llmResult.usedLlm ? llmResult.replyText : deterministicReply;

          const outputCheck = verifySafeOutput({
            outcome,
            reply: candidateReply,
            citation: citedArticle,
            rules
          });

          if (!outputCheck.safe) {
            securityEvents.push({
              type: "OUTPUT_GUARD_FALLBACK",
              detail: outputCheck.violations.join("; ")
            });
            reply = deterministicReply;
          } else {
            reply = candidateReply;
          }

          if (redactions.length > 0) {
            reply += " Note: Sensitive credentials in your message were automatically masked and were not stored or shared.";
          }

          decisionReason = `Matched ${retrieval.article.id} (${retrieval.article.title}) with confidence ${confidence} (threshold ${confidenceThreshold}).`;
        } else {
          ticketCreated = ticketService.create_ticket(
            employee.userId,
            classification.category,
            classification.priority,
            effectiveMessage.slice(0, 120)
          );
          outcome = "Ticket raised";
          decisionReason = `Retrieval confidence (${confidence}) is below threshold (${confidenceThreshold}); refused to guess and raised ${ticketCreated.ticketId}.`;
          reply = `I don't have a verified help article with enough confidence to resolve this safely, so I have raised ticket ${ticketCreated.ticketId} (${ticketCreated.category}, ${ticketCreated.priority} priority) for a human engineer.`;
          persistentStore.appendAudit({
            eventType: "TICKET_CREATED",
            actor: "ticket.service",
            conversationId,
            ticketId: ticketCreated.ticketId,
            details: { category: ticketCreated.category, priority: ticketCreated.priority, reason: "Below confidence threshold" }
          });
        }

        if (sanitization.injectionDetected && outcome !== "Refused") {
          reply += " Security notice: Prompt-override directives in your message were ignored; your IT issue was evaluated under standard policy.";
        }
      }
    }

    const effectivePriority = ticketCreated ? ticketCreated.priority : classification.priority;

    const record = {
      id: conversationId,
      timestamp: new Date().toISOString(),
      employee: {
        userId: employee.userId,
        fullName: employee.fullName,
        department: employee.department,
        device: employee.device,
        openTicketCount: openTickets.length
      },
      message: redactedText,
      sanitizedMessage: effectiveMessage,
      category: classification.category,
      priority: effectivePriority,
      inScope: classification.inScope,
      outcome,
      hardSecurityRefusal,
      confidence,
      confidenceThreshold,
      mode,
      llmFallbackReason,
      redactions,
      securityEvents,
      decisionReason,
      originalDecision: {
        category: classification.category,
        priority: effectivePriority,
        outcome,
        decisionReason
      },
      overridden: false,
      overrideHistory: [],
      citation: citedArticle,
      ticket: ticketCreated,
      reply
    };

    persistentStore.addConversation(record);
    return record;
  }

  /**
   * Allows an authorized human agent to override category, priority, or outcome
   * with a mandatory reason while preserving the original AI decision and enforcing
   * hard security refusal boundaries.
   */
  function overrideDecision({ conversationId, agentId, category, priority, outcome, reason }) {
    const allowedAgents = rules.authorizedOverrideAgents || [];
    if (!agentId || !allowedAgents.includes(agentId)) {
      const err = new Error(`Unauthorized agent override attempt by '${agentId || "unknown"}'.`);
      err.statusCode = 403;
      throw err;
    }

    if (!reason || !String(reason).trim()) {
      const err = new Error("A non-empty override reason is mandatory.");
      err.statusCode = 400;
      throw err;
    }

    const existing = persistentStore.getConversationById(conversationId);
    if (!existing) {
      const err = new Error(`Conversation not found: ${conversationId}`);
      err.statusCode = 404;
      throw err;
    }

    const validCategories = categories.map((c) => c.name);
    const validPriorities = rules.priorities || ["Low", "Medium", "High", "Critical"];
    const validOutcomes = rules.allowedOutcomes || [
      "Answered",
      "Partial (Answered + Refused)",
      "Ticket raised",
      "Refused"
    ];

    const nextCategory = category || existing.category;
    const nextPriority = priority || existing.priority;
    const nextOutcome = outcome || existing.outcome;

    if (!validCategories.includes(nextCategory)) {
      const err = new Error(`Invalid category: ${nextCategory}`);
      err.statusCode = 400;
      throw err;
    }
    if (!validPriorities.includes(nextPriority)) {
      const err = new Error(`Invalid priority: ${nextPriority}`);
      err.statusCode = 400;
      throw err;
    }
    if (!validOutcomes.includes(nextOutcome)) {
      const err = new Error(`Invalid outcome: ${nextOutcome}`);
      err.statusCode = 400;
      throw err;
    }

    // Security boundary: human overrides cannot bypass a hard security/policy refusal
    if (existing.hardSecurityRefusal && nextOutcome !== existing.originalDecision.outcome) {
      persistentStore.appendAudit({
        eventType: "HUMAN_OVERRIDE_REJECTED",
        actor: agentId,
        conversationId,
        details: {
          attemptedOutcome: nextOutcome,
          originalOutcome: existing.originalDecision.outcome,
          reason: String(reason).trim()
        }
      });
      const err = new Error(
        "Cannot override outcome on a hard security or policy refusal to bypass access/security controls."
      );
      err.statusCode = 403;
      throw err;
    }

    const overrideRecord = {
      overrideId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      agentId,
      reason: String(reason).trim(),
      previousValues: {
        category: existing.category,
        priority: existing.priority,
        outcome: existing.outcome
      },
      updatedValues: {
        category: nextCategory,
        priority: nextPriority,
        outcome: nextOutcome
      }
    };

    const updatedRecord = persistentStore.updateConversation(conversationId, (conv) => {
      conv.category = nextCategory;
      conv.priority = nextPriority;
      conv.outcome = nextOutcome;
      conv.overridden = true;
      conv.lastOverride = overrideRecord;
      conv.overrideHistory = [...(conv.overrideHistory || []), overrideRecord];
      if (conv.ticket) {
        conv.ticket.category = nextCategory;
        conv.ticket.priority = nextPriority;
      }
      return conv;
    });

    if (updatedRecord.ticket) {
      ticketService.updateTicket(updatedRecord.ticket.ticketId, {
        category: nextCategory,
        priority: nextPriority
      });
    }

    persistentStore.appendAudit({
      eventType: "HUMAN_OVERRIDE_APPLIED",
      actor: agentId,
      conversationId,
      ticketId: updatedRecord.ticket?.ticketId || null,
      details: {
        reason: overrideRecord.reason,
        previousValues: overrideRecord.previousValues,
        updatedValues: overrideRecord.updatedValues
      }
    });

    return updatedRecord;
  }

  function getDashboardState() {
    return {
      conversations: persistentStore.getConversations(),
      tickets: ticketService.listTickets(),
      auditTrail: persistentStore.getAuditTrail()
    };
  }

  function getAuditTrail() {
    return persistentStore.getAuditTrail();
  }

  return {
    handleMessage,
    overrideDecision,
    getDashboardState,
    getAuditTrail,
    getTrustedUser
  };
}
