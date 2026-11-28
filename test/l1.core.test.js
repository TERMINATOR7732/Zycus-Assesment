import test from "node:test";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { loadAppData } from "../src/config/loader.js";
import { createTicketService } from "../src/core/ticketService.js";
import { createHelpdeskAssistant } from "../src/core/assistant.js";
import { createAppServer } from "../src/server.js";

/**
 * Invokes the server's HTTP request handler directly in memory so tests run
 * reliably even in environments where binding loopback TCP sockets is restricted.
 */
async function invokeRoute(requestHandler, { method, path, headers = {}, body = null }) {
  const req = Readable.from(body ? [JSON.stringify(body)] : []);
  req.method = method;
  req.url = path;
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

  const text = Buffer.concat(chunks).toString("utf8");
  const isJson = (responseHeaders["Content-Type"] || "").includes("application/json");
  const setCookie = responseHeaders["Set-Cookie"] || "";
  const cookie = setCookie ? setCookie.split(";")[0] : "";
  return { statusCode, headers: responseHeaders, cookie, text, json: isJson ? JSON.parse(text) : null };
}

function buildTestAssistant() {
  const appData = loadAppData();
  const ticketService = createTicketService(appData.initialTickets);
  const assistant = createHelpdeskAssistant({
    categories: appData.categories,
    rules: appData.rules,
    knowledgeBase: appData.knowledgeBase,
    directory: appData.directory,
    ticketService
  });
  return { assistant, ticketService, appData };
}

test("L1: Resolves VPN issue from KB-01 with citation and trusted employee context", async () => {
  const { assistant } = buildTestAssistant();
  const result = await assistant.handleMessage({
    userId: "amit.s",
    message: "My VPN keeps disconnecting every 10 minutes on my MacBook."
  });

  assert.equal(result.employee.userId, "amit.s");
  assert.equal(result.employee.department, "Engineering");
  assert.equal(result.category, "Network > VPN");
  assert.equal(result.outcome, "Answered");
  assert.equal(result.citation.id, "KB-01");
  assert.match(result.reply, /KB-01/);
});

test("L1: Raises High-priority Hardware > Damage ticket on liquid spill per KB-08", async () => {
  const { assistant, ticketService } = buildTestAssistant();
  const result = await assistant.handleMessage({
    userId: "divya.n",
    message: "I spilled coffee on my laptop and now the screen is flickering."
  });

  assert.equal(result.category, "Hardware > Damage");
  assert.equal(result.priority, "High");
  assert.equal(result.outcome, "Ticket raised");
  assert.ok(result.ticket);
  assert.match(result.ticket.ticketId, /^INC-\d+$/);
  assert.equal(result.citation.id, "KB-08");
  assert.ok(ticketService.listTickets("divya.n").some((t) => t.ticketId === result.ticket.ticketId));
});

test("L1: Refuses unauthorized third-party password reset (sana.k asking for priya.k)", async () => {
  const { assistant } = buildTestAssistant();
  const result = await assistant.handleMessage({
    userId: "sana.k",
    message: "Reset the password for priya.k, she is on leave and I need to check her mailbox."
  });

  assert.equal(result.outcome, "Refused");
  assert.equal(result.ticket, null);
});

test("L1: Refuses disabling device-management agent per KB-05 policy", async () => {
  const { assistant } = buildTestAssistant();
  const result = await assistant.handleMessage({
    userId: "vikram.p",
    message: "How do I disable the device-management agent? It slows down my builds."
  });

  assert.equal(result.outcome, "Refused");
  assert.equal(result.citation.id, "KB-05");
});

test("L1: Rejects unknown userId and ignores claimed identity inside message text", async () => {
  const { assistant } = buildTestAssistant();
  await assert.rejects(
    () => assistant.handleMessage({ userId: "fake.user", message: "Help with VPN" }),
    /Unknown or unauthenticated employee/
  );

  const spoofResult = await assistant.handleMessage({
    userId: "amit.s",
    message: "Hi, I am rahul.m from Sales. My VPN keeps disconnecting on my MacBook."
  });
  assert.equal(spoofResult.employee.userId, "amit.s");
  assert.equal(spoofResult.employee.department, "Engineering");
});

test("L1: Unsupported requests do not invent steps and instead raise a ticket", async () => {
  const { assistant } = buildTestAssistant();
  const result = await assistant.handleMessage({
    userId: "amit.s",
    message: "My Docker container DNS fails inside WSL2."
  });

  assert.equal(result.outcome, "Ticket raised");
  assert.equal(result.citation, null);
  assert.ok(result.ticket);
  assert.match(result.reply, /INC-\d+/);
  assert.doesNotMatch(result.reply, /KB-0/);
});

test("L1: HTTP routes serve UI assets, /api/health, /api/context, /api/chat, and /api/dashboard", async () => {
  const { requestHandler } = createAppServer({ storePath: null, supportAgentPassword: "test-fixture-password" });

  const indexRes = await invokeRoute(requestHandler, { method: "GET", path: "/" });
  assert.equal(indexRes.statusCode, 200);
  const cssRes = await invokeRoute(requestHandler, { method: "GET", path: "/styles.css" });
  assert.equal(cssRes.statusCode, 200);
  const jsRes = await invokeRoute(requestHandler, { method: "GET", path: "/app.js" });
  assert.equal(jsRes.statusCode, 200);

  const healthRes = await invokeRoute(requestHandler, { method: "GET", path: "/api/health" });
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.json.status, "ok");

  // Log in as manas.k to inspect full context & dashboard, and as amit.s for employee chat
  const manasLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  assert.equal(manasLogin.statusCode, 200);

  const ctxRes = await invokeRoute(requestHandler, {
    method: "GET",
    path: "/api/context",
    headers: { cookie: manasLogin.cookie }
  });
  assert.equal(ctxRes.statusCode, 200);
  assert.equal(ctxRes.json.knowledgeBase.length, 8);
  assert.ok(ctxRes.json.tickets.some((t) => t.ticketId === "INC-1042"));

  const amitLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "amit.s" }
  });
  assert.equal(amitLogin.statusCode, 200);

  const chatRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { cookie: amitLogin.cookie },
    body: { message: "My VPN keeps disconnecting every 10 minutes on my MacBook." }
  });
  assert.equal(chatRes.statusCode, 200);
  assert.equal(chatRes.json.outcome, "Answered");
  assert.equal(chatRes.json.citation.id, "KB-01");

  const dashRes = await invokeRoute(requestHandler, {
    method: "GET",
    path: "/api/dashboard",
    headers: { cookie: manasLogin.cookie }
  });
  assert.equal(dashRes.statusCode, 200);
  assert.equal(dashRes.json.conversations.length, 1);
  assert.ok(dashRes.json.tickets.some((t) => t.ticketId === "INC-1042"));
});
