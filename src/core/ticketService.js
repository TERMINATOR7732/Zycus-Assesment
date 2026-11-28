import { createPersistentStore } from "./store.js";

/**
 * Persistent-backed mock ticket system.
 * Preserves INC-1042 from initialTickets and exposes create_ticket(user, category, priority, summary).
 */
export function createTicketService(initialTicketsOrOptions = []) {
  const options = Array.isArray(initialTicketsOrOptions)
    ? { initialTickets: initialTicketsOrOptions }
    : initialTicketsOrOptions || {};

  const store =
    options.store ||
    createPersistentStore({ initialTickets: options.initialTickets || [] });

  let simulatePostCreateTimeout = Boolean(options.simulatePostCreateTimeout);

  function setSimulatePostCreateTimeout(enabled) {
    simulatePostCreateTimeout = Boolean(enabled);
  }

  /**
   * Creates a new IT support ticket and persists it to the store.
   * When simulatePostCreateTimeout is enabled, simulates a downstream API timeout
   * AFTER the ticket has already been persisted (used to test Scenario 9).
   */
  function create_ticket(user, category, priority, summary) {
    const created = store.addTicket({
      userId: user,
      category,
      priority,
      summary,
      status: "Open",
      source: "AI Helpdesk Assistant"
    });

    if (simulatePostCreateTimeout) {
      simulatePostCreateTimeout = false;
      const err = new Error("Ticket API timed out after creating ticket on first call");
      err.code = "ETIMEDOUT";
      err.createdTicketId = created.ticketId;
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
    listTickets,
    updateTicket,
    setSimulatePostCreateTimeout
  };
}
