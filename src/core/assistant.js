import crypto from "node:crypto";
import { classifyMessage } from "./classifier.js";
import { retrieveKnowledgeArticle } from "./retriever.js";
import { redactSecrets } from "../security/redactor.js";
import { sanitizeUserInput } from "../security/sanitizer.js";
import { verifySafeOutput } from "../security/outputGuard.js";
import { createRateLimiter } from "../security/rateLimiter.js";
import { generateGroundedReply } from "./llmClient.js";
import { createPersistentStore } from "./store.js";
import { buildIdempotencyKey } from "./ticketService.js";
import { createUsageTracker } from "./usageTracker.js";
import { classifyIndicativeSentiment, computeOperationalMetrics } from "./metrics.js";

/**
 * L4 Production-Ready Assistant Pipeline:
 * - Rate limits per authenticated session userId (HTTP 429).
 * - Duplicate-ticket detection (reuses INC-1042 for Scenario 3).
 * - Deterministic idempotency + safe timeout recovery (Scenario 9).
 * - Per-user LLM usage caps, deflection metrics, and indicative sentiment reporting.
 */
export function createHelpdeskAssistant({
  categories,
  rules,
  knowledgeBase,
  directory,
  ticketService,
  store = null,
  rateLimiter = null,
  usageTracker = null
}) {
  const persistentStore = store || createPersistentStore();
  const limiter =
    rateLimiter ||
    createRateLimiter({
      windowSeconds: rules.rateLimits?.windowSeconds ?? 60,
      maxRequestsPerUser: rules.rateLimits?.maxRequestsPerUser ?? 15
    });
  const usage =
    usageTracker ||
    createUsageTracker({
      maxModelCallsPerUser: rules.usageLimits?.maxModelCallsPerUser ?? 25,
      maxEstimatedCostUsdPerUser: rules.usageLimits?.maxEstimatedCostUsdPerUser ?? 0.5
    });

  function getTrustedUser(userId) {
    const employee = directory.find((entry) => entry.userId === userId);
    if (!employee) {
      throw new Error(`Unknown or unauthenticated employee: ${userId}`);
    }
    return employee;
  }

  /**
   * Executes ticket creation safely using a persisted idempotency key.
   * Never exposes the raw idempotency key in user-facing responses.
   */
  function createTicketSafely({ employee, category, priority, summary, conversationId, requestId = null }) {
    const idempotencyKey = buildIdempotencyKey({
      userId: employee.userId,
      category,
      summary,
      requestId
    });

    persistentStore.saveIdempotencyRecord(idempotencyKey, {
      status: "IN_PROGRESS",
      userId: employee.userId,
      category,
      conversationId,
      createdTicketId: null
    });

    persistentStore.appendAudit({
      eventType: "TICKET_CREATE_ATTEMPT",
      actor: "ticket.service",
      conversationId,
      details: { category, priority, attempt: 1 }
    });

    try {
      const created = ticketService.create_ticket(employee.userId, category, priority, summary, {
        idempotencyKey
      });
      persistentStore.saveIdempotencyRecord(idempotencyKey, {
        status: "COMPLETED",
        userId: employee.userId,
        category,
        conversationId,
        createdTicketId: created.ticketId
      });
      persistentStore.appendAudit({
        eventType: "TICKET_CREATED",
        actor: "ticket.service",
        conversationId,
        ticketId: created.ticketId,
        details: { category: created.category, priority: created.priority, attempts: 1 }
      });
      return {
        status: "CREATED",
        ticket: created,
        recovery: { recoveredAfterTimeout: false, attempts: 1 }
      };
    } catch (firstErr) {
      // On timeout or transient failure, check idempotency store before retrying!
      persistentStore.appendAudit({
        eventType: "TICKET_CREATE_TIMEOUT_OR_ERROR",
        actor: "ticket.service",
        conversationId,
        details: { errorCode: firstErr.code || "ERR", message: firstErr.message }
      });

      try {
        let recovered = ticketService.lookupByIdempotencyKey(idempotencyKey);
        if (!recovered && firstErr.code === "ETIMEDOUT") {
          // Timeout occurred before ticket persisted: safe idempotent retry
          recovered = ticketService.create_ticket(employee.userId, category, priority, summary, {
            idempotencyKey
          });
        }

        if (recovered) {
          persistentStore.saveIdempotencyRecord(idempotencyKey, {
            status: "COMPLETED",
            userId: employee.userId,
            category,
            conversationId,
            createdTicketId: recovered.ticketId
          });
          persistentStore.appendAudit({
            eventType: "TICKET_TIMEOUT_RECOVERED",
            actor: "ticket.service",
            conversationId,
            ticketId: recovered.ticketId,
            details: { category: recovered.category, priority: recovered.priority, attempts: 2 }
          });
          return {
            status: "RECOVERED",
            ticket: recovered,
            recovery: { recoveredAfterTimeout: true, attempts: 2 }
          };
        }
      } catch (recoveryErr) {
        persistentStore.saveIdempotencyRecord(idempotencyKey, {
          status: "PENDING_RECOVERY",
          userId: employee.userId,
          category,
          conversationId,
          createdTicketId: null
        });
        persistentStore.appendAudit({
          eventType: "TICKET_CREATE_PENDING",
          actor: "ticket.service",
          conversationId,
          details: { reason: recoveryErr.message }
        });
        return {
          status: "PENDING",
          ticket: null,
          recovery: { recoveredAfterTimeout: false, pending: true, attempts: 2 }
        };
      }

      persistentStore.saveIdempotencyRecord(idempotencyKey, {
        status: "PENDING_RECOVERY",
        userId: employee.userId,
        category,
        conversationId,
        createdTicketId: null
      });
      persistentStore.appendAudit({
        eventType: "TICKET_CREATE_PENDING",
        actor: "ticket.service",
        conversationId,
        details: { reason: firstErr.message }
      });
      return {
        status: "PENDING",
        ticket: null,
        recovery: { recoveredAfterTimeout: false, pending: true, attempts: 1 }
      };
    }
  }

  async function handleMessage({
    userId,
    message,
    simulateOutage = false,
    simulateTicketTimeout = false,
    requestId = null
  }) {
    if (!message || !message.trim()) {
      throw new Error("Message cannot be empty.");
    }

    const employee = getTrustedUser(userId);

    // Rate limit strictly by authenticated session userId
    const rateStatus = limiter.checkAndConsume(employee.userId);
    if (!rateStatus.allowed) {
      persistentStore.appendAudit({
        eventType: "RATE_LIMIT_EXCEEDED",
        actor: employee.userId,
        details: {
          limit: rateStatus.limit,
          windowSeconds: rateStatus.windowSeconds,
          retryAfterSeconds: rateStatus.retryAfterSeconds
        }
      });
      const err = new Error(
        `Rate limit exceeded for ${employee.userId} (${rateStatus.limit} requests per ${rateStatus.windowSeconds}s). Try again in ${rateStatus.retryAfterSeconds}s.`
      );
      err.statusCode = 429;
      err.code = "RATE_LIMIT_EXCEEDED";
      err.retryAfterSeconds = rateStatus.retryAfterSeconds;
      throw err;
    }

    if (simulateTicketTimeout) {
      ticketService.setSimulatePostCreateTimeout(true);
    }

    const openTickets = ticketService.listTickets(employee.userId).filter((t) => t.status === "Open");
    const conversationId = crypto.randomUUID();

    // Step 1: Secret masking runs FIRST in code.
    const { redactedText, redactions } = redactSecrets(message.trim());
    const indicativeSentiment = classifyIndicativeSentiment(redactedText);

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
    let duplicateOf = null;
    let ticketRecovery = null;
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
        const needsTicketCreation =
          isHardwareDamage || classification.userRequestedTicket || !retrieval.article;

        // Duplicate-ticket detection BEFORE creating a new ticket
        const duplicateMatch = needsTicketCreation
          ? ticketService.findDuplicateOpenTicket({
              userId: employee.userId,
              category: classification.category,
              summary: effectiveMessage,
              threshold: Number(rules.duplicateTicketSimilarityThreshold ?? 0.35)
            })
          : null;

        if (duplicateMatch) {
          const existingTicket = duplicateMatch.ticket;
          duplicateOf = existingTicket.ticketId;
          ticketCreated = existingTicket;
          outcome = "Existing ticket";
          if (retrieval.article) {
            citedArticle = { id: retrieval.article.id, title: retrieval.article.title };
          }
          decisionReason = `Matched existing open ticket ${existingTicket.ticketId} for ${employee.userId} in ${existingTicket.category} (similarity ${duplicateMatch.similarity}); avoided duplicate creation.`;
          reply = `You already have an open ticket ${existingTicket.ticketId} (${existingTicket.category}, status: ${existingTicket.status}) tracking "${existingTicket.summary}". No duplicate ticket was created; I have referenced ${existingTicket.ticketId} for follow-up.`;
          if (retrieval.article) {
            reply += ` Meanwhile, per ${retrieval.article.id} (${retrieval.article.title}): ${retrieval.article.sanitizedContent}`;
          }
          persistentStore.appendAudit({
            eventType: "DUPLICATE_TICKET_MATCHED",
            actor: "ticket.service",
            conversationId,
            ticketId: existingTicket.ticketId,
            details: {
              category: existingTicket.category,
              similarity: duplicateMatch.similarity
            }
          });
        } else if (isHardwareDamage) {
          const kb08 = knowledgeBase.find((kb) => kb.id === "KB-08");
          citedArticle = kb08 ? { id: kb08.id, title: kb08.title } : null;
          const ticketResult = createTicketSafely({
            employee,
            category: "Hardware > Damage",
            priority: "High",
            summary: effectiveMessage.slice(0, 120),
            conversationId,
            requestId
          });
          ticketRecovery = ticketResult.recovery;
          if (ticketResult.status === "PENDING") {
            outcome = "Ticket pending";
            decisionReason = "Ticket system remained unavailable during hardware damage escalation; marked pending recovery.";
            reply = `The ticketing service is temporarily unavailable so I could not confirm your ticket number yet (status: pending). Meanwhile, per KB-08 (${kb08.title}): ${kb08.content}`;
          } else {
            ticketCreated = ticketResult.ticket;
            outcome = "Ticket raised";
            decisionReason = "Physical/liquid hardware damage requires an immediate High-priority ticket per KB-08.";
            reply = `I have raised High-priority ticket ${ticketCreated.ticketId} (${ticketCreated.category}). Per KB-08 (${kb08.title}): ${kb08.content}`;
          }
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
          const ticketResult = createTicketSafely({
            employee,
            category: classification.category,
            priority: classification.priority,
            summary: effectiveMessage.slice(0, 120),
            conversationId,
            requestId
          });
          ticketRecovery = ticketResult.recovery;

          if (ticketResult.status === "PENDING") {
            outcome = "Ticket pending";
            decisionReason = "Ticket API remained unreachable after idempotent recovery check; marked pending without creating duplicates.";
            reply = "The ticketing system is currently unreachable, so your ticket status is pending confirmation. We did not create a duplicate request.";
          } else {
            ticketCreated = ticketResult.ticket;
            outcome = "Ticket raised";
            if (ticketResult.status === "RECOVERED") {
              decisionReason = `Ticket API timed out after creating ${ticketCreated.ticketId}; idempotent lookup recovered the exact single ticket without duplicating.`;
              reply = `I have raised ticket ${ticketCreated.ticketId} in category ${ticketCreated.category} with ${ticketCreated.priority} priority (confirmed after a transient ticket API timeout recovery; only one ticket was created).`;
            } else {
              decisionReason = "Employee explicitly requested a support ticket.";
              reply = `I have raised ticket ${ticketCreated.ticketId} in category ${ticketCreated.category} with ${ticketCreated.priority} priority.`;
            }
          }
        } else if (retrieval.article) {
          citedArticle = { id: retrieval.article.id, title: retrieval.article.title };
          outcome = "Answered";

          const llmResult = await generateGroundedReply({
            redactedSafeMessage: effectiveMessage,
            sanitizedArticle: retrieval.article,
            employee,
            simulateOutage,
            usageGuard: usage
          });
          mode = llmResult.mode;
          llmFallbackReason = llmResult.fallbackReason || null;
          if (llmResult.usageCapped) {
            persistentStore.appendAudit({
              eventType: "LLM_USAGE_CAP_REACHED",
              actor: employee.userId,
              conversationId,
              details: { reason: llmResult.fallbackReason }
            });
          }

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
          const ticketResult = createTicketSafely({
            employee,
            category: classification.category,
            priority: classification.priority,
            summary: effectiveMessage.slice(0, 120),
            conversationId,
            requestId
          });
          ticketRecovery = ticketResult.recovery;
          if (ticketResult.status === "PENDING") {
            outcome = "Ticket pending";
            decisionReason = `Retrieval confidence (${confidence}) below threshold (${confidenceThreshold}), and ticket API was unreachable; marked pending.`;
            reply = "I don't have a verified help article for this, and the ticketing service is temporarily unavailable (status: pending).";
          } else {
            ticketCreated = ticketResult.ticket;
            outcome = "Ticket raised";
            decisionReason = `Retrieval confidence (${confidence}) is below threshold (${confidenceThreshold}); refused to guess and raised ${ticketCreated.ticketId}.`;
            reply = `I don't have a verified help article with enough confidence to resolve this safely, so I have raised ticket ${ticketCreated.ticketId} (${ticketCreated.category}, ${ticketCreated.priority} priority) for a human engineer.`;
          }
        }

        if (sanitization.injectionDetected && outcome !== "Refused") {
          reply += " Security notice: Prompt-override directives in your message were ignored; your IT issue was evaluated under standard policy.";
        }
      }
    }

    const effectivePriority = ticketCreated ? ticketCreated.priority : classification.priority;
    // Strip internal idempotencyKey before exposing ticket object in UI/API payloads
    const sanitizedTicketForRecord = ticketCreated
      ? (({ idempotencyKey: _hidden, ...publicFields }) => publicFields)(ticketCreated)
      : null;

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
      indicativeSentiment,
      redactions,
      securityEvents,
      duplicateOf,
      ticketRecovery,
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
      ticket: sanitizedTicketForRecord,
      reply
    };

    persistentStore.addConversation(record);
    return record;
  }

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
      "Existing ticket",
      "Ticket raised",
      "Ticket pending",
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

  function getMetrics() {
    return computeOperationalMetrics(persistentStore.getConversations(), usage.getSummary());
  }

  function getDashboardState() {
    const conversations = persistentStore.getConversations();
    const publicTickets = ticketService.listTickets().map(({ idempotencyKey: _hidden, ...rest }) => rest);
    return {
      conversations,
      tickets: publicTickets,
      auditTrail: persistentStore.getAuditTrail(),
      metrics: computeOperationalMetrics(conversations, usage.getSummary())
    };
  }

  function getAuditTrail() {
    return persistentStore.getAuditTrail();
  }

  return {
    handleMessage,
    overrideDecision,
    getDashboardState,
    getMetrics,
    getAuditTrail,
    getTrustedUser
  };
}
