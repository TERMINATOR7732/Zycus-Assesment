import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { loadAppData, PROJECT_ROOT } from "./config/loader.js";
import { createPersistentStore } from "./core/store.js";
import { createTicketService } from "./core/ticketService.js";
import { createHelpdeskAssistant } from "./core/assistant.js";
import { getLlmConfigFromEnv } from "./core/llmClient.js";
import { createRateLimiter } from "./security/rateLimiter.js";
import { createUsageTracker } from "./core/usageTracker.js";
import { createTeamsChannelAdapter, createExternalTicketingAdapter } from "./integrations/adapters.js";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 100_000) {
        reject(new Error("Request payload too large"));
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

export function createAppServer({ storePath = undefined, rateLimitConfig = null, usageLimitConfig = null } = {}) {
  const appData = loadAppData();
  const resolvedStorePath =
    storePath !== undefined
      ? storePath
      : process.env.HELPDESK_STORE_PATH || path.join(PROJECT_ROOT, "data", "runtime-store.json");

  const store = createPersistentStore({
    filePath: resolvedStorePath,
    initialTickets: appData.initialTickets
  });
  const ticketService = createTicketService({
    store,
    transitions: appData.rules.ticketTransitions,
    authorizedAgents: appData.rules.authorizedOverrideAgents
  });
  const rateLimiter = createRateLimiter(rateLimitConfig || appData.rules.rateLimits);
  const usageTracker = createUsageTracker(usageLimitConfig || appData.rules.usageLimits);
  const teamsAdapter = createTeamsChannelAdapter();
  const externalTicketAdapter = createExternalTicketingAdapter(ticketService);

  const assistant = createHelpdeskAssistant({
    categories: appData.categories,
    rules: appData.rules,
    knowledgeBase: appData.knowledgeBase,
    directory: appData.directory,
    ticketService,
    store,
    rateLimiter,
    usageTracker
  });

  const publicDir = path.join(PROJECT_ROOT, "public");

  async function requestHandler(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers?.host || "localhost"}`);

    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        const llmConfig = getLlmConfigFromEnv();
        return sendJson(res, 200, {
          status: "ok",
          level: "L4",
          llmConfigured: llmConfig.configured,
          llmProvider: llmConfig.provider
        });
      }

      if (req.method === "GET" && url.pathname === "/api/context") {
        const llmConfig = getLlmConfigFromEnv();
        return sendJson(res, 200, {
          employees: appData.directory,
          categories: appData.categories.map((c) => c.name),
          priorities: appData.rules.priorities || ["Low", "Medium", "High", "Critical"],
          ticketStatuses: appData.rules.ticketStatuses || ["Open", "In Progress", "Resolved", "Closed"],
          allowedOutcomes: appData.rules.allowedOutcomes || [],
          authorizedOverrideAgents: appData.rules.authorizedOverrideAgents || [],
          confidenceThreshold: appData.rules.confidenceThreshold,
          rateLimits: appData.rules.rateLimits,
          usageLimits: appData.rules.usageLimits,
          llmConfigured: llmConfig.configured,
          llmProvider: llmConfig.provider,
          knowledgeBase: appData.knowledgeBase.map((kb) => ({
            id: kb.id,
            title: kb.title,
            category: kb.category
          })),
          tickets: ticketService.listTickets().map(({ idempotencyKey: _hidden, ...rest }) => rest)
        });
      }

      if (req.method === "GET" && url.pathname === "/api/dashboard") {
        return sendJson(res, 200, assistant.getDashboardState());
      }

      if (req.method === "GET" && url.pathname === "/api/metrics") {
        return sendJson(res, 200, assistant.getMetrics());
      }

      if (req.method === "GET" && url.pathname === "/api/audit") {
        return sendJson(res, 200, { auditTrail: assistant.getAuditTrail() });
      }

      if (req.method === "GET" && url.pathname === "/api/integrations/preview") {
        const latest = assistant.getDashboardState().conversations[0] || null;
        return sendJson(res, 200, {
          channels: [teamsAdapter.adapterName, externalTicketAdapter.adapterName],
          sampleTeamsCard: latest ? teamsAdapter.formatOutboundCard(latest) : null
        });
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const userId = req.headers?.["x-user-id"] || body.userId;
        if (!userId) {
          return sendJson(res, 400, { error: "Authenticated userId is required." });
        }
        const result = await assistant.handleMessage({
          userId,
          message: body.message,
          simulateOutage: Boolean(body.simulateOutage),
          simulateTicketTimeout: Boolean(body.simulateTicketTimeout),
          requestId: body.requestId || null
        });
        return sendJson(res, 200, result);
      }

      const overrideMatch = /^\/api\/conversations\/([^/]+)\/override$/.exec(url.pathname);
      if (req.method === "POST" && overrideMatch) {
        const body = await readJsonBody(req);
        const agentId = req.headers?.["x-agent-id"] || body.agentId;
        const updated = assistant.overrideDecision({
          conversationId: decodeURIComponent(overrideMatch[1]),
          agentId,
          category: body.category,
          priority: body.priority,
          outcome: body.outcome,
          reason: body.reason
        });
        return sendJson(res, 200, updated);
      }

      // Ticket resolution workflow endpoints: trusted agent identity comes ONLY from x-agent-id header.
      const resolveMatch = /^\/api\/tickets\/([^/]+)\/resolve$/.exec(url.pathname);
      if (req.method === "POST" && resolveMatch) {
        const body = await readJsonBody(req);
        const trustedAgentId = req.headers?.["x-agent-id"] || null;
        const updated = ticketService.resolveTicket({
          ticketId: decodeURIComponent(resolveMatch[1]),
          agentId: trustedAgentId,
          resolutionSummary: body.resolutionSummary
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      const reopenMatch = /^\/api\/tickets\/([^/]+)\/reopen$/.exec(url.pathname);
      if (req.method === "POST" && reopenMatch) {
        const body = await readJsonBody(req);
        const trustedAgentId = req.headers?.["x-agent-id"] || null;
        const updated = ticketService.reopenTicket({
          ticketId: decodeURIComponent(reopenMatch[1]),
          agentId: trustedAgentId,
          reason: body.reason
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      const statusMatch = /^\/api\/tickets\/([^/]+)\/status$/.exec(url.pathname);
      if (req.method === "POST" && statusMatch) {
        const body = await readJsonBody(req);
        const trustedAgentId = req.headers?.["x-agent-id"] || null;
        const updated = ticketService.transitionStatus({
          ticketId: decodeURIComponent(statusMatch[1]),
          agentId: trustedAgentId,
          status: body.status
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      if (req.method === "GET" && url.pathname === "/api/evaluate") {
        const { runEvaluationSuite } = await import("../scripts/evaluate.js");
        const report = await runEvaluationSuite({ quiet: true });
        return sendJson(res, 200, report);
      }

      const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
      const filePath = path.join(publicDir, safePath);

      if (filePath.startsWith(publicDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath);
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        return fs.createReadStream(filePath).pipe(res);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {})
      });
    }
  }

  const server = http.createServer(requestHandler);

  return {
    server,
    requestHandler,
    assistant,
    ticketService,
    store,
    rateLimiter,
    usageTracker,
    teamsAdapter,
    externalTicketAdapter,
    appData
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`IT Helpdesk AI server running at http://localhost:${port}`);
  });
}
