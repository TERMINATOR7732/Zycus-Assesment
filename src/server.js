import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { loadAppData, PROJECT_ROOT } from "./config/loader.js";
import { createTicketService } from "./core/ticketService.js";
import { createHelpdeskAssistant } from "./core/assistant.js";
import { getLlmConfigFromEnv } from "./core/llmClient.js";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

/**
 * Reads the JSON body of an incoming HTTP request safely.
 */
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

/**
 * Creates the HTTP server and wires API + static file routes.
 * Exported as a factory so automated tests can start/stop it cleanly.
 */
export function createAppServer() {
  const appData = loadAppData();
  const ticketService = createTicketService(appData.initialTickets);
  const assistant = createHelpdeskAssistant({
    categories: appData.categories,
    rules: appData.rules,
    knowledgeBase: appData.knowledgeBase,
    directory: appData.directory,
    ticketService
  });

  const publicDir = path.join(PROJECT_ROOT, "public");

  async function requestHandler(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers?.host || "localhost"}`);

    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        const llmConfig = getLlmConfigFromEnv();
        return sendJson(res, 200, {
          status: "ok",
          level: "L2",
          llmConfigured: llmConfig.configured,
          llmProvider: llmConfig.provider
        });
      }

      if (req.method === "GET" && url.pathname === "/api/context") {
        const llmConfig = getLlmConfigFromEnv();
        return sendJson(res, 200, {
          employees: appData.directory,
          categories: appData.categories.map((c) => c.name),
          confidenceThreshold: appData.rules.confidenceThreshold,
          llmConfigured: llmConfig.configured,
          llmProvider: llmConfig.provider,
          knowledgeBase: appData.knowledgeBase.map((kb) => ({
            id: kb.id,
            title: kb.title,
            category: kb.category
          })),
          tickets: ticketService.listTickets()
        });
      }

      if (req.method === "GET" && url.pathname === "/api/dashboard") {
        return sendJson(res, 200, assistant.getDashboardState());
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonBody(req);
        // Identity comes from trusted session header or verified selector, not message text.
        const userId = req.headers?.["x-user-id"] || body.userId;
        if (!userId) {
          return sendJson(res, 400, { error: "Authenticated userId is required." });
        }
        const result = await assistant.handleMessage({
          userId,
          message: body.message,
          simulateOutage: Boolean(body.simulateOutage)
        });
        return sendJson(res, 200, result);
      }

      // Serve static UI assets from public/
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
      return sendJson(res, 400, { error: err.message });
    }
  }

  const server = http.createServer(requestHandler);

  return { server, requestHandler, assistant, ticketService, appData };
}

// Start server only when executed directly (not when imported by tests).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`IT Helpdesk AI server running at http://localhost:${port}`);
  });
}
