import test from "node:test";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { createAppServer } from "../src/server.js";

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

  const setCookie = responseHeaders["Set-Cookie"] || "";
  const cookie = setCookie ? setCookie.split(";")[0] : "";
  return {
    statusCode,
    headers: responseHeaders,
    setCookie,
    cookie,
    json: JSON.parse(Buffer.concat(chunks).toString("utf8"))
  };
}

test("RBAC Auth: Manas can log in with HttpOnly/SameSite cookie, wrong password fails and is audited without secrets", async () => {
  const { requestHandler, store } = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password"
  });

  const badLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "wrong-password-123" }
  });
  assert.equal(badLogin.statusCode, 401);
  assert.doesNotMatch(JSON.stringify(store.getAuditTrail()), /wrong-password-123|test-fixture-password/);
  assert.ok(store.getAuditTrail().some((a) => a.eventType === "AUTH_LOGIN_FAILED"));

  const goodLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  assert.equal(goodLogin.statusCode, 200);
  assert.equal(goodLogin.json.user.userId, "manas.k");
  assert.equal(goodLogin.json.user.fullName, "Manas A. Kulkarni");
  assert.equal(goodLogin.json.user.role, "Support Engineer");
  assert.equal(goodLogin.json.user.isSupportAgent, true);
  assert.match(goodLogin.setCookie, /HttpOnly/i);
  assert.match(goodLogin.setCookie, /SameSite=Lax/i);
  assert.ok(store.getAuditTrail().some((a) => a.eventType === "AUTH_LOGIN_SUCCESS" && a.actor === "manas.k"));
});

test("RBAC Auth: Ordinary employees (including arjun.t, rahul.m, neha.r) receive 403 on resolve, reopen, and status transitions", async () => {
  const { requestHandler, store } = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password"
  });

  for (const empId of ["arjun.t", "rahul.m", "neha.r"]) {
    const login = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/auth/login",
      body: { username: empId }
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json.user.isSupportAgent, false);

    // Ordinary employee cannot resolve tickets
    const resolveRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/resolve",
      headers: { cookie: login.cookie },
      body: { resolutionSummary: "Employee attempt" }
    });
    assert.equal(resolveRes.statusCode, 403);

    // Ordinary employee cannot change status
    const statusRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/status",
      headers: { cookie: login.cookie },
      body: { status: "In Progress" }
    });
    assert.equal(statusRes.statusCode, 403);

    // Ordinary employee cannot reopen tickets
    const reopenRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/reopen",
      headers: { cookie: login.cookie },
      body: { reason: "Employee reopen attempt" }
    });
    assert.equal(reopenRes.statusCode, 403);
  }

  assert.ok(store.getAuditTrail().some((a) => a.eventType === "TICKET_ACTION_UNAUTHORIZED"));
});

test("RBAC Anti-Spoofing: Spoofing x-agent-id, x-user-id, or request body agentId/userId/role never grants access", async () => {
  const { requestHandler } = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password"
  });

  // Unauthenticated with spoofed header & body -> 401
  const unauthResolve = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "manas.k", "x-user-id": "manas.k" },
    body: { agentId: "manas.k", userId: "manas.k", role: "Support Engineer", resolutionSummary: "Spoof" }
  });
  assert.equal(unauthResolve.statusCode, 401);

  const unauthStatus = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/status",
    headers: { "x-agent-id": "manas.k" },
    body: { agentId: "manas.k", status: "In Progress" }
  });
  assert.equal(unauthStatus.statusCode, 401);

  // Authenticated as ordinary employee arjun.t, trying to spoof manas.k in header AND body -> 403
  const arjunLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "arjun.t" }
  });
  const spoofAsEmp = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: arjunLogin.cookie, "x-agent-id": "manas.k" },
    body: { agentId: "manas.k", role: "Support Engineer", resolutionSummary: "Spoofed as employee" }
  });
  assert.equal(spoofAsEmp.statusCode, 403);

  // Spoofing x-user-id/body.userId on /api/chat still runs under authenticated session (arjun.t)
  const chatSpoof = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { cookie: arjunLogin.cookie, "x-user-id": "rahul.m" },
    body: { userId: "rahul.m", message: "My VPN keeps disconnecting every 10 minutes on my MacBook." }
  });
  assert.equal(chatSpoof.statusCode, 200);
  assert.equal(chatSpoof.json.employee.userId, "arjun.t");
});

test("RBAC Sessions: Logout invalidates session and invalid/expired cookies are rejected", async () => {
  const { requestHandler, store } = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password"
  });

  const manasLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  assert.equal(manasLogin.statusCode, 200);

  // Invalid cookie rejected -> 401
  const badCookieRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/status",
    headers: { cookie: "helpdesk_session=forged_invalid_token_value" },
    body: { status: "In Progress" }
  });
  assert.equal(badCookieRes.statusCode, 401);

  // Logout invalidates the session
  const logoutRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/logout",
    headers: { cookie: manasLogin.cookie }
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.ok(store.getAuditTrail().some((a) => a.eventType === "AUTH_LOGOUT" && a.actor === "manas.k"));

  // Reusing the logged-out session cookie must fail -> 401
  const postLogoutRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: manasLogin.cookie },
    body: { resolutionSummary: "Should fail after logout" }
  });
  assert.equal(postLogoutRes.statusCode, 401);

  // Expired session rejected -> 401
  const shortTtlServer = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password",
    sessionTtlMs: 25
  });
  const shortLogin = await invokeRoute(shortTtlServer.requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  await new Promise((r) => setTimeout(r, 40));
  const expiredRes = await invokeRoute(shortTtlServer.requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/status",
    headers: { cookie: shortLogin.cookie },
    body: { status: "In Progress" }
  });
  assert.equal(expiredRes.statusCode, 401);
});

test("RBAC End-to-End: Manas resolves and reopens while employee chat, ticket creation, duplicate detection, and timeout recovery still work", async () => {
  const { requestHandler } = createAppServer({
    storePath: null,
    supportAgentPassword: "test-fixture-password"
  });

  // 1. Employee neha.r creates a ticket with simulated timeout recovery
  const nehaLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "neha.r" }
  });
  const s9 = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { cookie: nehaLogin.cookie },
    body: { message: "My Mac is very slow since yesterday, please raise a ticket.", simulateTicketTimeout: true }
  });
  assert.equal(s9.statusCode, 200);
  assert.equal(s9.json.outcome, "Ticket raised");
  assert.equal(s9.json.ticketRecovery.recoveredAfterTimeout, true);

  // 2. Employee rahul.m matches existing INC-1042
  const rahulLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "rahul.m" }
  });
  const s3 = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { cookie: rahulLogin.cookie },
    body: { message: "Outlook stopped syncing again, please raise a ticket." }
  });
  assert.equal(s3.statusCode, 200);
  assert.equal(s3.json.outcome, "Existing ticket");
  assert.equal(s3.json.duplicateOf, "INC-1042");

  // 3. Manas logs in, resolves neha.r's ticket, and reopens it
  const manasLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  const ticketId = s9.json.ticket.ticketId;

  const resolved = await invokeRoute(requestHandler, {
    method: "POST",
    path: `/api/tickets/${ticketId}/resolve`,
    headers: { cookie: manasLogin.cookie },
    body: { resolutionSummary: "Cleared Spotlight index and freed 25% SSD space." }
  });
  assert.equal(resolved.statusCode, 200);
  assert.equal(resolved.json.status, "Resolved");
  assert.equal(resolved.json.resolvedBy, "manas.k");

  const reopened = await invokeRoute(requestHandler, {
    method: "POST",
    path: `/api/tickets/${ticketId}/reopen`,
    headers: { cookie: manasLogin.cookie },
    body: { reason: "High CPU returned on startup." }
  });
  assert.equal(reopened.statusCode, 200);
  assert.equal(reopened.json.status, "Open");
  assert.equal(reopened.json.reopenedBy, "manas.k");
});
