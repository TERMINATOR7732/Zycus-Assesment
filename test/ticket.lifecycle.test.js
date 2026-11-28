import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, PassThrough } from "node:stream";
import { createAppServer } from "../src/server.js";

function makeTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helpdesk-tickets-"));
  return { dir, filePath: path.join(dir, "store.json") };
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

async function loginManas(requestHandler) {
  const res = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "manas.k", password: "test-fixture-password" }
  });
  assert.equal(res.statusCode, 200);
  return res.cookie;
}

test("Ticket Lifecycle: Successful status transition, resolution, persistence across restart, and audit log", async () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const server1 = createAppServer({ storePath: filePath, supportAgentPassword: "test-fixture-password" });
    const manasCookie1 = await loginManas(server1.requestHandler);

    const inProgRes = await invokeRoute(server1.requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/status",
      headers: { cookie: manasCookie1 },
      body: { status: "In Progress" }
    });
    assert.equal(inProgRes.statusCode, 200);
    assert.equal(inProgRes.json.status, "In Progress");

    const resolveRes = await invokeRoute(server1.requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/resolve",
      headers: { cookie: manasCookie1 },
      body: { resolutionSummary: "Cleared Outlook offline cache and re-authenticated O365 profile per KB-03." }
    });
    assert.equal(resolveRes.statusCode, 200);
    assert.equal(resolveRes.json.status, "Resolved");
    assert.equal(resolveRes.json.resolvedBy, "manas.k");
    assert.ok(resolveRes.json.resolvedAt);
    assert.equal(resolveRes.json.summary, "Outlook not syncing");
    assert.ok(resolveRes.json.history.some((h) => h.action === "RESOLVED"));

    const server2 = createAppServer({ storePath: filePath, supportAgentPassword: "test-fixture-password" });
    const manasCookie2 = await loginManas(server2.requestHandler);
    const dash2 = await invokeRoute(server2.requestHandler, {
      method: "GET",
      path: "/api/dashboard",
      headers: { cookie: manasCookie2 }
    });
    const persisted = dash2.json.tickets.find((t) => t.ticketId === "INC-1042");
    assert.equal(persisted.status, "Resolved");
    assert.equal(persisted.resolvedBy, "manas.k");
    assert.match(persisted.resolutionSummary, /Cleared Outlook offline cache/);

    const auditRes = await invokeRoute(server2.requestHandler, {
      method: "GET",
      path: "/api/audit",
      headers: { cookie: manasCookie2 }
    });
    assert.ok(auditRes.json.auditTrail.some((a) => a.eventType === "TICKET_STATUS_UPDATED" && a.ticketId === "INC-1042"));
    assert.ok(auditRes.json.auditTrail.some((a) => a.eventType === "TICKET_RESOLVED" && a.ticketId === "INC-1042"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Ticket Lifecycle: Rejects missing resolution summary and invalid transitions", async () => {
  const { requestHandler } = createAppServer({ storePath: null, supportAgentPassword: "test-fixture-password" });
  const manasCookie = await loginManas(requestHandler);

  const missingSummary = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: manasCookie },
    body: { resolutionSummary: "   " }
  });
  assert.equal(missingSummary.statusCode, 400);

  const bypassResolve = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/status",
    headers: { cookie: manasCookie },
    body: { status: "Resolved" }
  });
  assert.equal(bypassResolve.statusCode, 400);

  const reopenOpen = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { cookie: manasCookie },
    body: { reason: "Testing invalid transition" }
  });
  assert.equal(reopenOpen.statusCode, 400);

  await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: manasCookie },
    body: { resolutionSummary: "Fixed sync." }
  });
  const doubleResolve = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: manasCookie },
    body: { resolutionSummary: "Fixed again." }
  });
  assert.equal(doubleResolve.statusCode, 400);
});

test("Ticket Lifecycle: Reopens resolved ticket with mandatory reason and preserves duplicate detection behavior", async () => {
  const { requestHandler } = createAppServer({ storePath: null, supportAgentPassword: "test-fixture-password" });
  const manasCookie = await loginManas(requestHandler);
  const rahulLogin = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/auth/login",
    body: { username: "rahul.m" }
  });

  await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { cookie: manasCookie },
    body: { resolutionSummary: "Reconfigured Outlook profile." }
  });

  const missingReason = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { cookie: manasCookie },
    body: { reason: "" }
  });
  assert.equal(missingReason.statusCode, 400);

  const reopenRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { cookie: manasCookie },
    body: { reason: "Issue recurred after morning macOS update." }
  });
  assert.equal(reopenRes.statusCode, 200);
  assert.equal(reopenRes.json.status, "Open");
  assert.equal(reopenRes.json.reopenedBy, "manas.k");
  assert.equal(reopenRes.json.reopenReason, "Issue recurred after morning macOS update.");

  const auditRes = await invokeRoute(requestHandler, {
    method: "GET",
    path: "/api/audit",
    headers: { cookie: manasCookie }
  });
  const reopenAudit = auditRes.json.auditTrail.find((a) => a.eventType === "TICKET_REOPENED");
  assert.ok(reopenAudit);
  assert.equal(reopenAudit.details.previousStatus, "Resolved");
  assert.equal(reopenAudit.details.newStatus, "Open");
  assert.equal(reopenAudit.details.agentId, "manas.k");

  const dupRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { cookie: rahulLogin.cookie },
    body: { message: "Outlook stopped syncing again, please raise a ticket." }
  });
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json.outcome, "Existing ticket");
  assert.equal(dupRes.json.duplicateOf, "INC-1042");
});
