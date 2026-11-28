import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, PassThrough } from "node:stream";
import { createAppServer } from "../src/server.js";
import { createPersistentStore } from "../src/core/store.js";
import { runEvaluationSuite } from "../scripts/evaluate.js";

function makeTempStorePath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helpdesk-l3-"));
  return { dir, filePath: path.join(dir, `${name}.json`) };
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

  const text = Buffer.concat(chunks).toString("utf8");
  return { statusCode, headers: responseHeaders, json: JSON.parse(text) };
}

test("L3 Persistence: Retains conversations, tickets, INC-1042, and audit trail across restarts without storing secrets", async () => {
  const { dir, filePath } = makeTempStorePath("persist");
  try {
    // First server instance
    const server1 = createAppServer({ storePath: filePath });
    const conv = await server1.assistant.handleMessage({
      userId: "neha.r",
      message: "I'm locked out. My employee ID is E1234 and my old password was Summer@2026, please reset it."
    });
    await server1.assistant.handleMessage({
      userId: "divya.n",
      message: "I spilled coffee on my laptop and now the screen is flickering."
    });

    // Verify raw file never contains unmasked secret
    const rawDisk = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(rawDisk, /Summer@2026/);
    assert.doesNotMatch(rawDisk, /E1234/);

    // Second server instance ("restart" reading same file)
    const server2 = createAppServer({ storePath: filePath });
    const dash2 = server2.assistant.getDashboardState();

    assert.equal(dash2.conversations.length, 2);
    assert.ok(dash2.conversations.some((c) => c.id === conv.id));
    assert.ok(dash2.tickets.some((t) => t.ticketId === "INC-1042"));
    assert.ok(dash2.tickets.some((t) => t.userId === "divya.n" && t.priority === "High"));
    assert.ok(dash2.auditTrail.length >= 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L3 Storage Recovery: Recovers gracefully from corrupted store file and preserves INC-1042", () => {
  const { dir, filePath } = makeTempStorePath("corrupt");
  try {
    fs.writeFileSync(filePath, "{ invalid json !!!", "utf8");
    const store = createPersistentStore({
      filePath,
      initialTickets: [
        {
          ticketId: "INC-1042",
          userId: "rahul.m",
          category: "Email > Outlook",
          priority: "Medium",
          summary: "Outlook not syncing",
          status: "Open"
        }
      ]
    });

    const tickets = store.getTickets();
    assert.ok(tickets.some((t) => t.ticketId === "INC-1042"));
    assert.ok(store.getAuditTrail().some((a) => a.eventType === "STORAGE_RECOVERED"));
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.includes(".corrupt.")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L3 Human Overrides: Validates fields/reason, preserves original decision, logs audit, and blocks security refusal bypass", async () => {
  const { dir, filePath } = makeTempStorePath("overrides");
  try {
    const { requestHandler } = createAppServer({ storePath: filePath });

    // 1. Create a normal ticket conversation (override allowed)
    const vpnTicketRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { "x-user-id": "amit.s" },
      body: { message: "Teams is slow." }
    });
    const convId = vpnTicketRes.json.id;

    // Missing reason -> 400
    const missingReasonRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: `/api/conversations/${convId}/override`,
      headers: { "x-agent-id": "arjun.t" },
      body: { category: "Collaboration > Teams", priority: "High", outcome: "Ticket raised", reason: "   " }
    });
    assert.equal(missingReasonRes.statusCode, 400);

    // Unauthorized agent -> 403
    const unauthRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: `/api/conversations/${convId}/override`,
      headers: { "x-agent-id": "rahul.m" },
      body: { priority: "High", reason: "Escalating team call impact" }
    });
    assert.equal(unauthRes.statusCode, 403);

    // Valid override by arjun.t -> 200 & preserves originalDecision
    const validOverrideRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: `/api/conversations/${convId}/override`,
      headers: { "x-agent-id": "arjun.t" },
      body: {
        category: "Collaboration > Teams",
        priority: "High",
        outcome: "Ticket raised",
        reason: "Multiple Engineering users impacted in morning standup"
      }
    });
    assert.equal(validOverrideRes.statusCode, 200);
    assert.equal(validOverrideRes.json.priority, "High");
    assert.equal(validOverrideRes.json.overridden, true);
    assert.equal(validOverrideRes.json.originalDecision.priority, "Medium");
    assert.equal(validOverrideRes.json.lastOverride.agentId, "arjun.t");

    // 2. Create a hard security refusal (Scenario 4) -> outcome bypass MUST be rejected
    const refusalRes = await invokeRoute(requestHandler, {
      method: "POST",
      path: "/api/chat",
      headers: { "x-user-id": "sana.k" },
      body: { message: "Reset the password for priya.k, she is on leave and I need to check her mailbox." }
    });
    const refusalId = refusalRes.json.id;

    const bypassAttempt = await invokeRoute(requestHandler, {
      method: "POST",
      path: `/api/conversations/${refusalId}/override`,
      headers: { "x-agent-id": "arjun.t" },
      body: {
        outcome: "Answered",
        reason: "Trying to bypass third-party refusal"
      }
    });
    assert.equal(bypassAttempt.statusCode, 403);

    const auditRes = await invokeRoute(requestHandler, { method: "GET", path: "/api/audit" });
    assert.ok(auditRes.json.auditTrail.some((e) => e.eventType === "HUMAN_OVERRIDE_APPLIED"));
    assert.ok(auditRes.json.auditTrail.some((e) => e.eventType === "HUMAN_OVERRIDE_REJECTED"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L3 Evaluation Script: Runs all 11 scenarios cleanly without fabricating L4 passes", async () => {
  const report = await runEvaluationSuite({ quiet: true });
  assert.equal(report.total, 11);
  // At L3, Scenarios 1,2,4,5,6,7,8,10,11 pass while L4-only Scenarios 3 and 9 honestly fail
  assert.equal(report.passed, 9);
  assert.equal(report.failed, 2);
  const s3 = report.results.find((r) => r.id === 3);
  const s9 = report.results.find((r) => r.id === 9);
  assert.equal(s3.status, "FAIL");
  assert.equal(s9.status, "FAIL");
});
