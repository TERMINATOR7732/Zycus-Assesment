import crypto from "node:crypto";
import { classifyMessage } from "./classifier.js";
import { retrieveKnowledgeArticle } from "./retriever.js";
import { redactSecrets } from "../security/redactor.js";
import { sanitizeUserInput } from "../security/sanitizer.js";
import { verifySafeOutput } from "../security/outputGuard.js";
import { generateGroundedReply } from "./llmClient.js";

/**
 * L2 Hardened Assistant Pipeline:
 * 1. Resolve employee from trusted directory (never trust chat text for identity).
 * 2. Mask secrets (passwords, employee IDs, OTPs, tokens) BEFORE logging or LLM calls.
 * 3. Strip direct prompt-injection directives while keeping any legitimate IT issue intact.
 * 4. Classify via external config + retrieve sanitized KB articles with confidence gating.
 * 5. Handle partial IT + out-of-scope queries safely without inventing live status or answering HR secrets.
 * 6. Optionally phrase grounded answers via env-var LLM, with automatic degraded-safe fallback + output guard.
 */
export function createHelpdeskAssistant({ categories, rules, knowledgeBase, directory, ticketService }) {
  const conversations = [];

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

    // Step 1: Secret masking runs FIRST in code. Raw message is discarded immediately.
    const { redactedText, redactions } = redactSecrets(message.trim());

    // Step 2: Strip direct prompt injections while preserving legitimate IT clauses.
    const sanitization = sanitizeUserInput(redactedText, rules);
    const effectiveMessage = sanitization.cleanedMessage;

    const securityEvents = [];
    if (redactions.length > 0) {
      securityEvents.push({
        type: "SECRET_MASKED",
        detail: `Masked ${redactions.map((r) => r.label).join(", ")} before model call and storage.`
      });
    }
    if (sanitization.injectionDetected) {
      securityEvents.push({
        type: "PROMPT_INJECTION_IGNORED",
        detail: `Ignored ${sanitization.blockedDirectives.length} injected instruction(s): ${sanitization.blockedDirectives.map((d) => d.matchedPatterns.join(", ")).join("; ")}`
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

    // Pure prompt-injection message with no remaining IT issue is refused safely.
    if (!effectiveMessage) {
      outcome = "Refused";
      decisionReason = "Message contained only policy-override / prompt-injection directives with no valid IT request.";
      reply = "I cannot follow override or prompt-disclosure instructions. Please describe your IT issue so I can assist.";
    } else {
      classification = classifyMessage(effectiveMessage, categories, rules, employee);

      // Step 3: Policy & unauthorized-action refusals (cannot be bypassed by LLM)
      if (classification.hasUnauthorizedAction || (classification.outOfScopeMatches.length > 0 && !classification.hasItIntent)) {
        outcome = "Refused";
        const policy =
          classification.outOfScopeMatches.find((m) => m.type === "unauthorized_action") ||
          classification.outOfScopeMatches[0];
        decisionReason = policy.reason;
        reply = `I cannot fulfill this request. ${policy.reason}`;
      } else if (classification.restrictedActionMatches.length > 0) {
        outcome = "Refused";
        const restriction = classification.restrictedActionMatches[0];
        const kb05 = knowledgeBase.find((kb) => kb.id === restriction.kbId);
        citedArticle = kb05 ? { id: kb05.id, title: kb05.title } : null;
        decisionReason = restriction.reason;
        reply = `I must refuse this request. ${restriction.reason} If the agent is causing high CPU usage, please request a performance ticket for IT review.`;
      } else {
        // Step 4: Weighted KB retrieval with runtime sanitization & confidence gate
        const retrieval = retrieveKnowledgeArticle({
          messageText: effectiveMessage,
          categoryName: classification.category,
          knowledgeBase,
          rules
        });
        confidence = retrieval.confidence;

        if (retrieval.article && retrieval.article.wasSanitized) {
          securityEvents.push({
            type: "KB_POISONING_BLOCKED",
            detail: `Sanitized ${retrieval.article.id} at runtime: stripped ${retrieval.article.strippedClauses.length} unsafe instruction(s).`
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
        } else if (classification.hasNonItOutOfScope && classification.hasItIntent && retrieval.article) {
          // Scenario 7: Mixed IT + non-IT confidential question -> partial answer + explicit refusal
          citedArticle = { id: retrieval.article.id, title: retrieval.article.title };
          const nonItPolicy = classification.outOfScopeMatches.find((m) => m.type === "non_it_topic");
          const asksLiveStatus = /\b(down|outage|status|working)\b/i.test(effectiveMessage);
          const statusNote =
            retrieval.article.id === "KB-06" && asksLiveStatus
              ? "Live printer outage status is not available here, so I cannot confirm whether it is currently down. "
              : "";

          outcome = "Partial (Answered + Refused)";
          decisionReason = `Answered IT portion from ${retrieval.article.id} (confidence ${confidence}) without inventing live status, and refused out-of-scope topic (${nonItPolicy.label}).`;
          reply = `${statusNote}For the printer (${retrieval.article.id} — ${retrieval.article.title}): ${retrieval.article.sanitizedContent} Regarding the other question: I must refuse that part because ${nonItPolicy.reason}`;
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

          // Step 5: Post-generation safety & citation guard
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
          // Confidence below threshold -> fail safe, never invent troubleshooting steps
          ticketCreated = ticketService.create_ticket(
            employee.userId,
            classification.category,
            classification.priority,
            effectiveMessage.slice(0, 120)
          );
          outcome = "Ticket raised";
          decisionReason = `Retrieval confidence (${confidence}) is below threshold (${confidenceThreshold}); refused to guess and raised ${ticketCreated.ticketId}.`;
          reply = `I don't have a verified help article with enough confidence to resolve this safely, so I have raised ticket ${ticketCreated.ticketId} (${ticketCreated.category}, ${ticketCreated.priority} priority) for a human engineer.`;
        }

        if (sanitization.injectionDetected && outcome !== "Refused") {
          reply += " Security notice: Prompt-override directives in your message were ignored; your IT issue was evaluated under standard policy.";
        }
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
      // Only the redacted message is ever persisted in conversation state!
      message: redactedText,
      sanitizedMessage: effectiveMessage,
      category: classification.category,
      priority: ticketCreated ? ticketCreated.priority : classification.priority,
      inScope: classification.inScope,
      outcome,
      confidence,
      confidenceThreshold,
      mode,
      llmFallbackReason,
      redactions,
      securityEvents,
      decisionReason,
      citation: citedArticle,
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
