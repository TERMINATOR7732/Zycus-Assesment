/**
 * Local stub adapters illustrating where future Microsoft Teams and enterprise
 * ticketing integrations (e.g., ServiceNow / Jira Service Management) connect.
 * Performs zero external network calls and stores no external credentials.
 */

/**
 * Stub adapter for Microsoft Teams Bot Framework integration.
 * In production, an inbound Teams webhook route would verify the Bot Framework
 * JWT, extract `activity.from.aadObjectId` -> trusted directory userId, call
 * `assistant.handleMessage(...)`, and post the formatted Adaptive Card back.
 */
export function createTeamsChannelAdapter() {
  function parseInboundActivity(activity = {}) {
    return {
      channel: "msteams",
      trustedUserId: activity.from?.userId || null,
      text: String(activity.text || "").trim(),
      conversationRef: activity.conversation?.id || null
    };
  }

  function formatOutboundCard(decisionRecord) {
    return {
      type: "message",
      channelId: "msteams",
      summary: `${decisionRecord.outcome}: ${decisionRecord.category}`,
      card: {
        title: `IT Helpdesk (${decisionRecord.outcome})`,
        category: decisionRecord.category,
        priority: decisionRecord.priority,
        body: decisionRecord.reply,
        citation: decisionRecord.citation?.id || null,
        ticketId: decisionRecord.ticket?.ticketId || decisionRecord.duplicateOf || null
      }
    };
  }

  return {
    adapterName: "msteams-stub",
    parseInboundActivity,
    formatOutboundCard
  };
}

/**
 * Stub adapter wrapping our local ticketService to mirror an external
 * ticketing REST client (e.g., ServiceNow Table API / Jira Issue API)
 * with idempotency header propagation (`Idempotency-Key`).
 */
export function createExternalTicketingAdapter(ticketService) {
  function createRemoteTicket({ userId, category, priority, summary, idempotencyKey }) {
    const ticket = ticketService.create_ticket(userId, category, priority, summary, {
      idempotencyKey
    });
    return {
      adapterName: "external-ticketing-stub",
      externalSystem: "ServiceNow/Jira (Local Mock)",
      ticket
    };
  }

  function getTicketByIdempotencyKey(idempotencyKey) {
    return ticketService.lookupByIdempotencyKey(idempotencyKey);
  }

  function findOpenTickets(userId) {
    return ticketService.listTickets(userId).filter((t) => t.status === "Open");
  }

  return {
    adapterName: "external-ticketing-stub",
    createRemoteTicket,
    getTicketByIdempotencyKey,
    findOpenTickets
  };
}
