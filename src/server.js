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
import { createAuthService } from "./security/auth.js";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function loadLocalEnvIfPresent() {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed optional .env file
    }
  }
}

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

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

export function createAppServer({
  storePath = undefined,
  rateLimitConfig = null,
  usageLimitConfig = null,
  supportAgentPassword = undefined,
  sessionTtlMs = undefined
} = {}) {
  loadLocalEnvIfPresent();
  const appData = loadAppData();
  const resolvedStorePath =
    storePath !== undefined
      ? storePath
      : process.env.HELPDESK_STORE_PATH || path.join(PROJECT_ROOT, "data", "runtime-store.json");

  const store = createPersistentStore({
    filePath: resolvedStorePath,
    initialTickets: appData.initialTickets
  });
  const authorizedSupportAgents = appData.rules.authorizedSupportAgents || ["manas.k"];
  const ticketService = createTicketService({
    store,
    transitions: appData.rules.ticketTransitions,
    authorizedAgents: authorizedSupportAgents
  });
  const rateLimiter = createRateLimiter(rateLimitConfig || appData.rules.rateLimits);
  const usageTracker = createUsageTracker(usageLimitConfig || appData.rules.usageLimits);
  const teamsAdapter = createTeamsChannelAdapter();
  const externalTicketAdapter = createExternalTicketingAdapter(ticketService);
  const authService = createAuthService({
    directory: appData.directory,
    store,
    ...(supportAgentPassword !== undefined ? { supportAgentPassword } : {}),
    ...(sessionTtlMs !== undefined ? { sessionTtlMs } : {})
  });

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

  function requireAuthenticatedSession(req) {
    const session = authService.authenticateRequest(req);
    if (!session) {
      const err = new Error("Authentication required. Please log in.");
      err.statusCode = 401;
      err.code = "UNAUTHENTICATED";
      throw err;
    }
    return session;
  }

  function requireSupportEngineer(req, actionName, ticketId = null) {
    const session = requireAuthenticatedSession(req);
    const isAuthorized =
      session.isSupportAgent === true &&
      session.role === "Support Engineer" &&
      authorizedSupportAgents.includes(session.userId);

    if (!isAuthorized) {
      store.appendAudit({
        eventType: "TICKET_ACTION_UNAUTHORIZED",
        actor: session.userId,
        ticketId,
        details: {
          action: actionName,
          role: session.role
        }
      });
      const err = new Error(
        `Forbidden: Support Engineer role (manas.k) is required for '${actionName}'.`
      );
      err.statusCode = 403;
      err.code = "FORBIDDEN";
      throw err;
    }

    return session;
  }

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

      if (req.method === "POST" && url.pathname === "/api/auth/login") {
        const body = await readJsonBody(req);
        const { rawToken, session } = authService.login({
          username: body.username,
          password: body.password
        });
        return sendJson(
          res,
          200,
          { authenticated: true, user: session },
          { "Set-Cookie": authService.buildSessionCookie(rawToken) }
        );
      }

      if (req.method === "POST" && url.pathname === "/api/auth/logout") {
        authService.logout(req);
        return sendJson(
          res,
          200,
          { authenticated: false, ok: true },
          { "Set-Cookie": authService.buildClearCookie() }
        );
      }

      if (req.method === "GET" && url.pathname === "/api/auth/me") {
        const session = authService.authenticateRequest(req);
        if (!session) {
          return sendJson(res, 200, { authenticated: false, user: null });
        }
        return sendJson(res, 200, { authenticated: true, user: session });
      }

      if (req.method === "GET" && url.pathname === "/api/context") {
        const session = authService.authenticateRequest(req);
        const llmConfig = getLlmConfigFromEnv();
        const publicDirectory = appData.directory.map((emp) => ({
          userId: emp.userId,
          fullName: emp.fullName,
          department: emp.department,
          role: emp.role,
          isSupportAgent: Boolean(emp.isSupportAgent),
          device: emp.device
        }));

        const visibleTickets = session
          ? (session.isSupportAgent
              ? ticketService.listTickets()
              : ticketService.listTickets(session.userId)
            ).map(({ idempotencyKey: _hidden, ...rest }) => rest)
          : [];

        return sendJson(res, 200, {
          employees: publicDirectory,
          categories: appData.categories.map((c) => c.name),
          priorities: appData.rules.priorities || ["Low", "Medium", "High", "Critical"],
          ticketStatuses: appData.rules.ticketStatuses || ["Open", "In Progress", "Resolved", "Closed"],
          allowedOutcomes: appData.rules.allowedOutcomes || [],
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
          tickets: visibleTickets
        });
      }

      if (req.method === "GET" && url.pathname === "/api/dashboard") {
        const session = requireAuthenticatedSession(req);
        const fullState = assistant.getDashboardState();
        if (session.isSupportAgent) {
          return sendJson(res, 200, fullState);
        }
        // Ordinary employees see only their own conversations and tickets (never global audit/other users).
        return sendJson(res, 200, {
          conversations: fullState.conversations.filter(
            (c) => c.employee.userId === session.userId
          ),
          tickets: fullState.tickets.filter((t) => t.userId === session.userId),
          auditTrail: [],
          metrics: null
        });
      }

      if (req.method === "GET" && url.pathname === "/api/metrics") {
        requireSupportEngineer(req, "view_metrics");
        return sendJson(res, 200, assistant.getMetrics());
      }

      if (req.method === "GET" && url.pathname === "/api/audit") {
        requireSupportEngineer(req, "view_audit");
        return sendJson(res, 200, { auditTrail: assistant.getAuditTrail() });
      }

      if (req.method === "GET" && url.pathname === "/api/integrations/preview") {
        requireSupportEngineer(req, "view_integrations");
        const latest = assistant.getDashboardState().conversations[0] || null;
        return sendJson(res, 200, {
          channels: [teamsAdapter.adapterName, externalTicketAdapter.adapterName],
          sampleTeamsCard: latest ? teamsAdapter.formatOutboundCard(latest) : null
        });
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const session = requireAuthenticatedSession(req);
        const body = await readJsonBody(req);
        // Identity comes strictly from the verified server session cookie, never headers or request body.
        const result = await assistant.handleMessage({
          userId: session.userId,
          message: body.message,
          simulateOutage: Boolean(body.simulateOutage),
          simulateTicketTimeout: Boolean(body.simulateTicketTimeout),
          requestId: body.requestId || null
        });
        return sendJson(res, 200, result);
      }

      const overrideMatch = /^\/api\/conversations\/([^/]+)\/override$/.exec(url.pathname);
      if (req.method === "POST" && overrideMatch) {
        const session = requireSupportEngineer(req, "override_decision");
        const body = await readJsonBody(req);
        const updated = assistant.overrideDecision({
          conversationId: decodeURIComponent(overrideMatch[1]),
          agentId: session.userId,
          category: body.category,
          priority: body.priority,
          outcome: body.outcome,
          reason: body.reason
        });
        return sendJson(res, 200, updated);
      }

      const resolveMatch = /^\/api\/tickets\/([^/]+)\/resolve$/.exec(url.pathname);
      if (req.method === "POST" && resolveMatch) {
        const ticketId = decodeURIComponent(resolveMatch[1]);
        const session = requireSupportEngineer(req, "resolve_ticket", ticketId);
        const body = await readJsonBody(req);
        const updated = ticketService.resolveTicket({
          ticketId,
          agentId: session.userId,
          resolutionSummary: body.resolutionSummary
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      const reopenMatch = /^\/api\/tickets\/([^/]+)\/reopen$/.exec(url.pathname);
      if (req.method === "POST" && reopenMatch) {
        const ticketId = decodeURIComponent(reopenMatch[1]);
        const session = requireSupportEngineer(req, "reopen_ticket", ticketId);
        const body = await readJsonBody(req);
        const updated = ticketService.reopenTicket({
          ticketId,
          agentId: session.userId,
          reason: body.reason
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      const statusMatch = /^\/api\/tickets\/([^/]+)\/status$/.exec(url.pathname);
      if (req.method === "POST" && statusMatch) {
        const ticketId = decodeURIComponent(statusMatch[1]);
        const session = requireSupportEngineer(req, "transition_ticket_status", ticketId);
        const body = await readJsonBody(req);
        const updated = ticketService.transitionStatus({
          ticketId,
          agentId: session.userId,
          status: body.status
        });
        const { idempotencyKey: _hidden, ...publicTicket } = updated;
        return sendJson(res, 200, publicTicket);
      }

      if (req.method === "GET" && url.pathname === "/api/evaluate") {
        requireSupportEngineer(req, "run_evaluation");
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
    authService,
    rateLimiter,
    usageTracker,
    teamsAdapter,
    externalTicketAdapter,
    appData
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  loadLocalEnvIfPresent();
  const port = Number(process.env.PORT || 3000);
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`IT Helpdesk AI server running at http://localhost:${port}`);
  });
}
