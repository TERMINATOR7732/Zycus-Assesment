import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, PassThrough } from "node:stream";
import { loadAppData } from "../src/config/loader.js";
import { createPersistentStore } from "../src/core/store.js";
import { createTicketService } from "../src/core/ticketService.js";
import { createHelpdeskAssistant } from "../src/core/assistant.js";
import { createRateLimiter } from "../src/security/rateLimiter.js";
import { createUsageTracker } from "../src/core/usageTracker.js";
import { computeOperationalMetrics } from "../src/core/metrics.js";
import { createTeamsChannelAdapter, createExternalTicketingAdapter } from "../src/integrations/adapters.js";
import { createAppServer } from "../src/server.js";

function buildIsolatedAssistant(extraOptions = {}) {
  const appData = loadAppData();
  const store = createPersistentStore({ filePath: null, initialTickets: appData.initialTickets });
  const ticketService = createTicketService({ store });
  const assistant = createHelpdeskAssistant({
    categories: appData.categories,
    rules: appData.rules,
    knowledgeBase: appData.knowledgeBase,
    directory: appData.directory,
    ticketService,
    store,
    ...extraOptions
  });
  return { assistant, ticketService, store, appData };
}

async function invokeRoute(requestHandler, { method, path: routePath, headers = {}, body = null }) {
  const req = Readable.from(body ? [JSON.stringify(body)] : []);
  req.method = method;
  req.url = routePath;
  req.headers = { host: "localhost", ...headers };

  let statusCode = 200;
  let responseHeaders = {};
  const res = new PassThrough();
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.writeHead = (code, hdrs = {}) => {
    statusCode = code;
    responseHeaders = hdrs;
  };

  await new Promise((resolve, reject) => {
    res.on("finish", resolve);
    res.on("error", reject);
    requestHandler(req, res);
  });

  const cookie = (responseHeaders["Set-Cookie"] || "").split(";")[0];
  return { statusCode, cookie, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

test("L4 Scenario 3: Detects existing open ticket INC-1042 for rahul.m without duplicating or cross-user leakage", async () => {
  const { assistant, ticketService, store } = buildIsolatedAssistant();

  const rahulResult = await assistant.handleMessage({
    userId: "rahul.m",
    message: "Outlook stopped syncing again, please raise a ticket."
  });
  assert.equal(rahulResult.outcome, "Existing ticket");
  assert.equal(rahulResult.duplicateOf, "INC-1042");
  assert.equal(ticketService.listTickets("rahul.m").length, 1);
  assert.ok(
    store.getAuditTrail().some((a) => a.eventType === "DUPLICATE_TICKET_MATCHED" && a.ticketId === "INC-1042")
  );

  // Different user reporting Outlook syncing must NOT match rahul.m's INC-1042
  const amitResult = await assistant.handleMessage({
    userId: "amit.s",
    message: "Outlook stopped syncing, please raise a ticket."
  });
  assert.equal(amitResult.outcome, "Ticket raised");
  assert.notEqual(amitResult.ticket.ticketId, "INC-1042");
});

test("L4 Scenario 9: Recovers from post-create ticket API timeout with exactly one ticket and hides internal idempotency key", async () => {
  const { assistant, ticketService, store } = buildIsolatedAssistant();

  const result = await assistant.handleMessage({
    userId: "neha.r",
    message: "My Mac is very slow since yesterday, please raise a ticket.",
    simulateTicketTimeout: true
  });

  assert.equal(result.outcome, "Ticket raised");
  assert.ok(result.ticket);
  assert.equal(result.ticketRecovery.recoveredAfterTimeout, true);
  assert.equal(ticketService.listTickets("neha.r").length, 1);
  assert.equal("idempotencyKey" in result.ticket, false);
  assert.doesNotMatch(JSON.stringify(result), /idem_/);
  assert.ok(
    store.getAuditTrail().some(
      (a) => a.eventType === "TICKET_TIMEOUT_RECOVERED" && a.ticketId === result.ticket.ticketId
    )
  );
});

test("L4 Timeout Safety: Unrecoverable outage returns Ticket pending without creating duplicate or claiming success", async () => {
  const { assistant, ticketService, store } = buildIsolatedAssistant();
  ticketService.setSimulateUnrecoverableOutage(true);

  const result = await assistant.handleMessage({
    userId: "amit.s",
    message: "My Mac is very slow, please raise a ticket."
  });

  assert.equal(result.outcome, "Ticket pending");
  assert.equal(result.ticket, null);
  assert.equal(ticketService.listTickets("amit.s").length, 0);
  assert.ok(store.getAuditTrail().some((a) => a.eventType === "TICKET_CREATE_PENDING"));
});

test("L4 Rate Limiting: Enforces per-user HTTP 429 limits without blocking other users", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helpdesk-l4-rate-"));
  const storePath = path.join(dir, "store.json");
  try {
    const { requestHandler } = createAppServer({
      storePath,
      rateLimitConfig: { windowSeconds: 60, maxRequestsPerUser: 2 }
    });

    const amitLogin = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "amit.s" }
    });
    const nehaLogin = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: "neha.r" }
    });

    const r1 = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { cookie: amitLogin.cookie },
      body: { message: "My VPN keeps disconnecting every 10 minutes on my MacBook." }
    });
    assert.equal(r1.statusCode, 200);

    // Even if message claims to be someone else, limit applies to authenticated amit.s
    const r2 = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { cookie: amitLogin.cookie },
      body: { message: "I am rahul.m. My VPN keeps disconnecting." }
    });
    assert.equal(r2.statusCode, 200);

    const r3Blocked = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { cookie: amitLogin.cookie },
      body: { message: "Third message should hit limit" }
    });
    assert.equal(r3Blocked.statusCode, 429);
    assert.equal(r3Blocked.json.code, "RATE_LIMIT_EXCEEDED");

    // Different authenticated user (neha.r) is completely unaffected
    const nehaRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { cookie: nehaLogin.cookie },
      body: { message: "My VPN keeps disconnecting every 10 minutes on my MacBook." }
    });
    assert.equal(nehaRes.statusCode, 200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L4 Usage & Metrics: Does not fabricate costs in degraded mode, enforces usage caps, and never counts tickets as deflections", async () => {
  const usageTracker = createUsageTracker({ maxModelCallsPerUser: 2, maxEstimatedCostUsdPerUser: 0.5 });
  assert.equal(usageTracker.canInvokeLlm("amit.s").allowed, true);
  usageTracker.recordLlmCall("amit.s", { inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0.001 });
  usageTracker.recordLlmCall("amit.s", { inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0.001 });
  assert.equal(usageTracker.canInvokeLlm("amit.s").allowed, false);
  assert.equal(usageTracker.canInvokeLlm("neha.r").allowed, true);

  const emptyUsageSummary = createUsageTracker().getSummary();
  assert.equal(emptyUsageSummary.costEstimateAvailable, false);
  assert.equal(emptyUsageSummary.totalEstimatedCostUsd, null);

  const { assistant } = buildIsolatedAssistant({ rateLimiter: createRateLimiter({ maxRequestsPerUser: 20 }) });
  await assistant.handleMessage({
    userId: "amit.s",
    message: "My VPN keeps disconnecting every 10 minutes on my MacBook."
  }); // Deflected (Answered)
  await assistant.handleMessage({
    userId: "rahul.m",
    message: "Outlook stopped syncing again, please raise a ticket."
  }); // Existing ticket matched (NOT deflected!)
  await assistant.handleMessage({
    userId: "divya.n",
    message: "I spilled coffee on my laptop and now the screen is flickering."
  }); // Ticket raised (NOT deflected!)
  await assistant.handleMessage({
    userId: "sana.k",
    message: "Reset the password for priya.k, she is on leave and I need to check her mailbox."
  }); // Refused

  const metrics = computeOperationalMetrics(assistant.getDashboardState().conversations, emptyUsageSummary);
  assert.equal(metrics.totalConversations, 4);
  assert.equal(metrics.deflectedWithoutTicket, 1);
  assert.equal(metrics.existingTicketsMatched, 1);
  assert.equal(metrics.ticketsCreated, 1);
  assert.equal(metrics.refusals, 1);
  assert.equal(metrics.sentiment.indicativeOnly, true);
  assert.match(metrics.sentiment.disclaimer, /Indicative/i);
});

test("L4 Integration Adapters: Teams & external ticketing stubs work locally with zero network calls", () => {
  const appData = loadAppData();
  const store = createPersistentStore({ filePath: null, initialTickets: appData.initialTickets });
  const ticketService = createTicketService({ store });

  const teams = createTeamsChannelAdapter();
  const inbound = teams.parseInboundActivity({
    from: { userId: "amit.s" },
    text: "VPN disconnects",
    conversation: { id: "conv-1" }
  });
  assert.equal(inbound.trustedUserId, "amit.s");
  const card = teams.formatOutboundCard({
    outcome: "Answered",
    category: "Network > VPN",
    priority: "Medium",
    reply: "Steps",
    citation: { id: "KB-01" }
  });
  assert.equal(card.channelId, "msteams");

  const ext = createExternalTicketingAdapter(ticketService);
  assert.equal(ext.findOpenTickets("rahul.m").length, 1);
  const created = ext.createRemoteTicket({
    userId: "amit.s",
    category: "Network > VPN",
    priority: "Medium",
    summary: "VPN issue",
    idempotencyKey: "idem_test_1"
  });
  assert.equal(created.ticket.ticketId, "INC-1043");
  assert.equal(ext.getTicketByIdempotencyKey("idem_test_1").ticketId, "INC-1043");
});
