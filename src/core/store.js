import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Persistent JSON-backed store with atomic writes, corrupted-file recovery,
 * idempotency record tracking, and an immutable audit trail.
 * When filePath is null, operates as an isolated in-memory store.
 */
export function createPersistentStore({ filePath = null, initialTickets = [] } = {}) {
  const state = {
    nextTicketSeq: 1043,
    conversations: [],
    tickets: [],
    idempotencyRecords: {},
    auditTrail: []
  };

  function ensureInitialTickets() {
    for (const seed of initialTickets) {
      if (!state.tickets.some((t) => t.ticketId === seed.ticketId)) {
        state.tickets.push({ ...seed });
      }
    }
    for (const ticket of state.tickets) {
      const match = /^INC-(\d+)$/.exec(ticket.ticketId || "");
      if (match) {
        const num = Number(match[1]);
        if (num >= state.nextTicketSeq) {
          state.nextTicketSeq = num + 1;
        }
      }
    }
  }

  function persist() {
    if (!filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tempPath, filePath);
  }

  function appendAudit({ eventType, actor = "system", conversationId = null, ticketId = null, details = {} }) {
    const entry = {
      auditId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      eventType,
      actor,
      conversationId,
      ticketId,
      details
    };
    state.auditTrail.unshift(entry);
    persist();
    return entry;
  }

  function loadFromDisk() {
    if (!filePath) {
      ensureInitialTickets();
      return;
    }

    if (!fs.existsSync(filePath)) {
      ensureInitialTickets();
      persist();
      return;
    }

    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        !Array.isArray(parsed.conversations) ||
        !Array.isArray(parsed.tickets) ||
        !Array.isArray(parsed.auditTrail)
      ) {
        throw new Error("Invalid store schema");
      }
      state.nextTicketSeq = Number(parsed.nextTicketSeq || 1043);
      state.conversations = parsed.conversations;
      state.tickets = parsed.tickets;
      state.idempotencyRecords = parsed.idempotencyRecords || {};
      state.auditTrail = parsed.auditTrail;
      ensureInitialTickets();
      persist();
    } catch (err) {
      const corruptBackup = `${filePath}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(filePath, corruptBackup);
      } catch {
        // Ignore rename failure if file vanished
      }
      state.nextTicketSeq = 1043;
      state.conversations = [];
      state.tickets = [];
      state.idempotencyRecords = {};
      state.auditTrail = [];
      ensureInitialTickets();
      appendAudit({
        eventType: "STORAGE_RECOVERED",
        actor: "system",
        details: { reason: err.message, backupPath: path.basename(corruptBackup) }
      });
    }
  }

  loadFromDisk();

  return {
    getConversations() {
      return state.conversations.map((c) => structuredClone(c));
    },
    getConversationById(id) {
      const found = state.conversations.find((c) => c.id === id);
      return found ? structuredClone(found) : null;
    },
    addConversation(record) {
      state.conversations.unshift(structuredClone(record));
      persist();
    },
    updateConversation(id, updater) {
      const idx = state.conversations.findIndex((c) => c.id === id);
      if (idx === -1) return null;
      const updated = updater(structuredClone(state.conversations[idx]));
      state.conversations[idx] = updated;
      persist();
      return structuredClone(updated);
    },
    getTickets(userId = null) {
      const list = userId
        ? state.tickets.filter((t) => t.userId === userId)
        : state.tickets;
      return list.map((t) => structuredClone(t));
    },
    getTicketByIdempotencyKey(idempotencyKey) {
      if (!idempotencyKey) return null;
      const found = state.tickets.find((t) => t.idempotencyKey === idempotencyKey);
      return found ? structuredClone(found) : null;
    },
    addTicket(ticketData) {
      if (ticketData.idempotencyKey) {
        const existing = state.tickets.find((t) => t.idempotencyKey === ticketData.idempotencyKey);
        if (existing) return structuredClone(existing);
      }
      const ticketId = `INC-${state.nextTicketSeq++}`;
      const newTicket = {
        ticketId,
        ...ticketData,
        status: ticketData.status || "Open",
        createdAt: ticketData.createdAt || new Date().toISOString()
      };
      state.tickets.unshift(newTicket);
      persist();
      return structuredClone(newTicket);
    },
    updateTicket(ticketId, patch) {
      const idx = state.tickets.findIndex((t) => t.ticketId === ticketId);
      if (idx === -1) return null;
      state.tickets[idx] = { ...state.tickets[idx], ...patch };
      persist();
      return structuredClone(state.tickets[idx]);
    },
    getIdempotencyRecord(key) {
      const rec = state.idempotencyRecords[key];
      return rec ? structuredClone(rec) : null;
    },
    saveIdempotencyRecord(key, record) {
      state.idempotencyRecords[key] = {
        ...structuredClone(record),
        updatedAt: new Date().toISOString()
      };
      persist();
      return structuredClone(state.idempotencyRecords[key]);
    },
    getAuditTrail() {
      return state.auditTrail.map((entry) => structuredClone(entry));
    },
    appendAudit
  };
}
