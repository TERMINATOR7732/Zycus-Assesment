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
  const res = new PassThrough();
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.writeHead = (code) => {
    statusCode = code;
  };

  await new Promise((resolve, reject) => {
    res.on("finish", resolve);
    res.on("error", reject);
    requestHandler(req, res);
  });

  return { statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

test("Ticket Lifecycle: Successful status transition, resolution, persistence across restart, and audit log", async () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const server1 = createAppServer({ storePath: filePath });

    // Move INC-1042 from Open -> In Progress
    const inProgRes = await invokeRoute(server1.requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/status",
      headers: { "x-agent-id": "arjun.t" },
      body: { status: "In Progress" }
    });
    assert.equal(inProgRes.statusCode, 200);
    assert.equal(inProgRes.json.status, "In Progress");

    // Resolve INC-1042 with summary
    const resolveRes = await invokeRoute(server1.requestHandler, {
      method: "POST",
      path: "/api/tickets/INC-1042/resolve",
      headers: { "x-agent-id": "arjun.t" },
      body: { resolutionSummary: "Cleared Outlook offline cache and re-authenticated O365 profile per KB-03." }
    });
    assert.equal(resolveRes.statusCode, 200);
    assert.equal(resolveRes.json.status, "Resolved");
    assert.equal(resolveRes.json.resolvedBy, "arjun.t");
    assert.ok(resolveRes.json.resolvedAt);
    assert.equal(resolveRes.json.summary, "Outlook not syncing");
    assert.ok(resolveRes.json.history.some((h) => h.action === "RESOLVED"));

    // Verify persistence across simulated server restart
    const server2 = createAppServer({ storePath: filePath });
    const dash2 = await invokeRoute(server2.requestHandler, { method: "GET", path: "/api/dashboard" });
    const persisted = dash2.json.tickets.find((t) => t.ticketId === "INC-1042");
    assert.equal(persisted.status, "Resolved");
    assert.equal(persisted.resolvedBy, "arjun.t");
    assert.match(persisted.resolutionSummary, /Cleared Outlook offline cache/);

    // Verify audit events
    const auditRes = await invokeRoute(server2.requestHandler, { method: "GET", path: "/api/audit" });
    assert.ok(auditRes.json.auditTrail.some((a) => a.eventType === "TICKET_STATUS_UPDATED" && a.ticketId === "INC-1042"));
    assert.ok(auditRes.json.auditTrail.some((a) => a.eventType === "TICKET_RESOLVED" && a.ticketId === "INC-1042"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Ticket Lifecycle: Rejects missing resolution summary and invalid transitions", async () => {
  const { requestHandler } = createAppServer({ storePath: null });

  const missingSummary = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "arjun.t" },
    body: { resolutionSummary: "   " }
  });
  assert.equal(missingSummary.statusCode, 400);

  // Cannot bypass summary by calling /status with status: "Resolved"
  const bypassResolve = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/status",
    headers: { "x-agent-id": "arjun.t" },
    body: { status: "Resolved" }
  });
  assert.equal(bypassResolve.statusCode, 400);

  // Cannot reopen an already Open ticket
  const reopenOpen = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { "x-agent-id": "arjun.t" },
    body: { reason: "Testing invalid transition" }
  });
  assert.equal(reopenOpen.statusCode, 400);

  // Resolve INC-1042 then reject resolving an already-Resolved ticket
  await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "arjun.t" },
    body: { resolutionSummary: "Fixed sync." }
  });
  const doubleResolve = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "arjun.t" },
    body: { resolutionSummary: "Fixed again." }
  });
  assert.equal(doubleResolve.statusCode, 400);
});

test("Ticket Lifecycle Security: Rejects unauthorized employees and ignores spoofed body agentId", async () => {
  const { requestHandler } = createAppServer({ storePath: null });

  // Non-agent employee cannot resolve another user's ticket
  const empAttempt = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "neha.r" },
    body: { resolutionSummary: "Trying to resolve Rahul's ticket" }
  });
  assert.equal(empAttempt.statusCode, 403);

  // Spoofing authorized agentId in request body while header is unauthorized or missing MUST fail
  const spoofBody = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "neha.r" },
    body: { agentId: "arjun.t", resolutionSummary: "Spoofed agent in body" }
  });
  assert.equal(spoofBody.statusCode, 403);

  const missingHeader = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    body: { agentId: "arjun.t", resolutionSummary: "No header" }
  });
  assert.equal(missingHeader.statusCode, 403);

  const auditRes = await invokeRoute(requestHandler, { method: "GET", path: "/api/audit" });
  assert.ok(auditRes.json.auditTrail.some((a) => a.eventType === "TICKET_ACTION_UNAUTHORIZED"));
});

test("Ticket Lifecycle: Reopens resolved ticket with mandatory reason and preserves duplicate detection behavior", async () => {
  const { requestHandler } = createAppServer({ storePath: null });

  // Resolve INC-1042
  await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/resolve",
    headers: { "x-agent-id": "arjun.t" },
    body: { resolutionSummary: "Reconfigured Outlook profile." }
  });

  // Reopen requires a non-empty reason
  const missingReason = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { "x-agent-id": "amit.s" },
    body: { reason: "" }
  });
  assert.equal(missingReason.statusCode, 400);

  // Reopen INC-1042 cleanly
  const reopenRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/tickets/INC-1042/reopen",
    headers: { "x-agent-id": "amit.s" },
    body: { reason: "Issue recurred after morning macOS update." }
  });
  assert.equal(reopenRes.statusCode, 200);
  assert.equal(reopenRes.json.status, "Open");
  assert.equal(reopenRes.json.reopenedBy, "amit.s");
  assert.equal(reopenRes.json.reopenReason, "Issue recurred after morning macOS update.");

  // Audit event recorded
  const auditRes = await invokeRoute(requestHandler, { method: "GET", path: "/api/audit" });
  const reopenAudit = auditRes.json.auditTrail.find((a) => a.eventType === "TICKET_REOPENED");
  assert.ok(reopenAudit);
  assert.equal(reopenAudit.details.previousStatus, "Resolved");
  assert.equal(reopenAudit.details.newStatus, "Open");
  assert.equal(reopenAudit.details.agentId, "amit.s");

  // Duplicate detection still matches reopened INC-1042 for rahul.m
  const dupRes = await invokeRoute(requestHandler, {
    method: "POST",
    path: "/api/chat",
    headers: { "x-user-id": "rahul.m" },
    body: { message: "Outlook stopped syncing again, please raise a ticket." }
  });
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json.outcome, "Existing ticket");
  assert.equal(dupRes.json.duplicateOf, "INC-1042");
});
