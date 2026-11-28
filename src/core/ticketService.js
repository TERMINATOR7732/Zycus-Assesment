/**
 * In-memory mock ticket system for L1.
 * Seeded with data/initial_tickets.json (including rahul.m's INC-1042).
 * Exposes create_ticket(user, category, priority, summary) as required by the spec.
 */
export function createTicketService(initialTickets = []) {
  const tickets = initialTickets.map((ticket) => ({ ...ticket }));
  let nextSequenceNumber = 1043;

  /**
   * Creates a new IT support ticket and returns the created ticket record.
   */
  function create_ticket(user, category, priority, summary) {
    const ticketId = `INC-${nextSequenceNumber++}`;
    const newTicket = {
      ticketId,
      userId: user,
      category,
      priority,
      summary,
      status: "Open",
      createdAt: new Date().toISOString(),
      source: "AI Helpdesk Assistant"
    };
    tickets.unshift(newTicket);
    return newTicket;
  }

  /**
   * Returns all tickets, optionally filtered by userId.
   */
  function listTickets(userId = null) {
    if (!userId) {
      return tickets.map((t) => ({ ...t }));
    }
    return tickets.filter((t) => t.userId === userId).map((t) => ({ ...t }));
  }

  return {
    create_ticket,
    listTickets
  };
}
