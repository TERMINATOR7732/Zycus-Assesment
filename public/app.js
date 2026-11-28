const state = {
  employees: [],
  categories: [],
  priorities: ["Low", "Medium", "High", "Critical"],
  allowedOutcomes: [
    "Answered",
    "Partial (Answered + Refused)",
    "Existing ticket",
    "Ticket raised",
    "Ticket pending",
    "Refused"
  ],
  authorizedOverrideAgents: [],
  knowledgeBase: [],
  conversations: [],
  tickets: [],
  auditTrail: [],
  metrics: null,
  confidenceThreshold: 0.42,
  llmConfigured: false,
  llmProvider: "none",
  selectedUserId: "amit.s",
  selectedConversationId: null,
  selectedTicketId: null
};

const elements = {
  navItems: document.querySelectorAll(".nav-item"),
  views: document.querySelectorAll(".view"),
  pageTitle: document.getElementById("page-title"),
  pageSubtitle: document.getElementById("page-subtitle"),
  userSelect: document.getElementById("user-select"),
  activeUserPill: document.getElementById("active-user-pill"),
  metaDept: document.getElementById("meta-dept"),
  metaDevice: document.getElementById("meta-device"),
  metaOpenTickets: document.getElementById("meta-open-tickets"),
  simulateOutageToggle: document.getElementById("simulate-outage-toggle"),
  simulateTimeoutToggle: document.getElementById("simulate-timeout-toggle"),
  llmStatusLabel: document.getElementById("llm-status-label"),
  thresholdLabel: document.getElementById("threshold-label"),
  chatForm: document.getElementById("chat-form"),
  issueInput: document.getElementById("issue-input"),
  submitBtn: document.getElementById("submit-btn"),
  formStatus: document.getElementById("form-status"),
  latestResolution: document.getElementById("latest-resolution"),
  employeeTicketsOwner: document.getElementById("employee-tickets-owner"),
  employeeTicketsList: document.getElementById("employee-tickets-list"),
  kbIndexList: document.getElementById("kb-index-list"),
  navConvCount: document.getElementById("nav-conv-count"),
  navTicketCount: document.getElementById("nav-ticket-count"),
  navSecCount: document.getElementById("nav-sec-count"),
  navAuditCount: document.getElementById("nav-audit-count"),
  statTotal: document.getElementById("stat-total"),
  statAnswered: document.getElementById("stat-answered"),
  statTickets: document.getElementById("stat-tickets"),
  statMatched: document.getElementById("stat-matched"),
  statRefused: document.getElementById("stat-refused"),
  statSentiment: document.getElementById("stat-sentiment"),
  usageStrip: document.getElementById("usage-strip"),
  filterOutcome: document.getElementById("filter-outcome"),
  conversationsTbody: document.getElementById("conversations-tbody"),
  inspectorBody: document.getElementById("inspector-body"),
  ticketsTbody: document.getElementById("tickets-tbody"),
  ticketInspectorBody: document.getElementById("ticket-inspector-body"),
  ticketAgentSelect: document.getElementById("ticket-agent-select"),
  securityTbody: document.getElementById("security-tbody"),
  auditTbody: document.getElementById("audit-tbody"),
  runEvalBtn: document.getElementById("run-eval-btn"),
  evalSummary: document.getElementById("eval-summary"),
  evalTbody: document.getElementById("eval-tbody")
};

const VIEW_HEADERS = {
  intake: {
    title: "Employee Support Intake",
    subtitle: "Submit an IT issue. Secrets are masked in code, duplicates reuse existing tickets, and timeouts recover safely."
  },
  operations: {
    title: "Helpdesk Lead Operations Console",
    subtitle: "Inspect persisted conversations, deflection/sentiment metrics, security events, and apply audited human overrides."
  },
  tickets: {
    title: "IT Support Ticket Queue",
    subtitle: "Persistent support tickets including INC-1042 and idempotently created tickets."
  },
  security: {
    title: "Runtime Security Controls Log",
    subtitle: "Audit of masked secrets, ignored prompt-injection attempts, and sanitized knowledge base clauses."
  },
  audit: {
    title: "Immutable Operations Audit Trail",
    subtitle: "Chronological governance ledger covering intake, duplicates, timeout recoveries, rate limits, and overrides."
  },
  evaluate: {
    title: "11-Scenario Assessment Evaluation",
    subtitle: "Executes all 11 official scenarios in an isolated store and measures real PASS/FAIL outcomes."
  }
};

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

function outcomeBadgeClass(outcome) {
  if (outcome === "Answered" || outcome === "PASS" || outcome === "Resolved") return "badge badge-answered";
  if (outcome === "Refused" || outcome === "FAIL" || outcome === "Ticket pending") return "badge badge-refused";
  if (outcome === "Closed") return "badge badge-neutral";
  return "badge badge-ticket";
}

function formatTime(isoString) {
  return new Date(isoString).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function switchView(viewName) {
  elements.navItems.forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  elements.views.forEach((section) => section.classList.toggle("active", section.id === `view-${viewName}`));
  elements.pageTitle.textContent = VIEW_HEADERS[viewName].title;
  elements.pageSubtitle.textContent = VIEW_HEADERS[viewName].subtitle;
}

function renderEmployeeContext() {
  const employee = state.employees.find((e) => e.userId === state.selectedUserId);
  if (!employee) return;

  const openTickets = state.tickets.filter((t) => t.userId === employee.userId && t.status === "Open");
  elements.activeUserPill.textContent = `session: ${employee.userId} (${employee.department})`;
  elements.metaDept.textContent = employee.department;
  elements.metaDevice.textContent = employee.device;
  elements.metaOpenTickets.textContent = String(openTickets.length);
  elements.employeeTicketsOwner.textContent = employee.fullName;

  if (openTickets.length === 0) {
    elements.employeeTicketsList.innerHTML = '<div class="empty-state">No open tickets for this employee.</div>';
  } else {
    elements.employeeTicketsList.innerHTML = openTickets
      .map(
        (t) => `
      <div class="ticket-mini">
        <div class="ticket-mini-top">
          <strong>${escapeHtml(t.ticketId)}</strong>
          <span>${escapeHtml(t.priority)} · ${escapeHtml(t.category)}</span>
        </div>
        <div class="ticket-mini-summary">${escapeHtml(t.summary)}</div>
      </div>`
      )
      .join("");
  }
}

function renderKnowledgeBaseIndex() {
  elements.kbIndexList.innerHTML = state.knowledgeBase
    .map(
      (kb) => `
    <div class="kb-row">
      <span class="kb-id">${escapeHtml(kb.id)}</span>
      <span>${escapeHtml(kb.title)}</span>
    </div>`
    )
    .join("");
}

function renderLatestResolution(record) {
  if (!record) return;
  const evidenceLabel = record.duplicateOf
    ? `${record.duplicateOf} (Existing open ticket reused)`
    : record.ticket
      ? `${record.ticket.ticketId} (${record.ticket.status})`
      : record.citation
        ? `${record.citation.id}: ${record.citation.title}`
        : "Policy Rule";

  const notices = (record.securityEvents || []).map(
    (ev) => `<strong>${escapeHtml(ev.type)}:</strong> ${escapeHtml(ev.detail)}`
  );
  if (record.ticketRecovery?.recoveredAfterTimeout) {
    notices.push(
      `<strong>TIMEOUT_RECOVERED:</strong> Ticket API timed out after create; idempotent lookup recovered single ticket ${escapeHtml(record.ticket?.ticketId)}.`
    );
  }
  const securityNotes = notices.join("<br />");

  elements.latestResolution.classList.remove("empty");
  elements.latestResolution.innerHTML = `
    <div class="decision-header">
      <div class="decision-badges">
        <span class="${outcomeBadgeClass(record.outcome)}">${escapeHtml(record.outcome)}</span>
        <span class="badge badge-neutral">${escapeHtml(record.category)}</span>
        <span class="badge badge-neutral">Priority: ${escapeHtml(record.priority)}</span>
        <span class="badge badge-neutral mono">${escapeHtml(record.mode)}</span>
      </div>
      <span class="mono">${escapeHtml(formatTime(record.timestamp))}</span>
    </div>
    ${securityNotes ? `<div class="security-banner">${securityNotes}</div>` : ""}
    <div class="reply-text">${escapeHtml(record.reply)}</div>
    <div class="evidence-grid">
      <div class="evidence-item">
        <span>Evidence / Source</span>
        <strong>${escapeHtml(evidenceLabel)}</strong>
      </div>
      <div class="evidence-item">
        <span>Confidence / Threshold</span>
        <strong class="mono">${Number(record.confidence || 0).toFixed(2)} / ${Number(record.confidenceThreshold || 0.42).toFixed(2)}</strong>
      </div>
      <div class="evidence-item" style="grid-column: span 2;">
        <span>Decision Rationale</span>
        <strong>${escapeHtml(record.decisionReason)}</strong>
      </div>
    </div>
  `;
}

function renderOperationsDashboard() {
  const m = state.metrics || {
    totalConversations: state.conversations.length,
    deflectedWithoutTicket: 0,
    deflectionRatePct: 0,
    ticketsCreated: 0,
    existingTicketsMatched: 0,
    refusals: 0,
    sentiment: { distribution: { positive: 0, neutral: 0, negative: 0 } },
    usage: { totalModelCalls: 0, note: "Unavailable" }
  };

  const securityEventCount = state.conversations.reduce(
    (acc, c) => acc + (c.securityEvents ? c.securityEvents.length : 0),
    0
  );

  elements.navConvCount.textContent = String(m.totalConversations);
  elements.navTicketCount.textContent = String(state.tickets.length);
  elements.navSecCount.textContent = String(securityEventCount);
  elements.navAuditCount.textContent = String(state.auditTrail.length);

  elements.statTotal.textContent = String(m.totalConversations);
  elements.statAnswered.textContent = `${m.deflectedWithoutTicket} (${m.deflectionRatePct}%)`;
  elements.statTickets.textContent = String(m.ticketsCreated);
  elements.statMatched.textContent = String(m.existingTicketsMatched);
  elements.statRefused.textContent = String(m.refusals);

  const dist = m.sentiment?.distribution || { positive: 0, neutral: 0, negative: 0 };
  elements.statSentiment.textContent = `${dist.positive}+ / ${dist.neutral}~ / ${dist.negative}-`;

  const costText = m.usage?.costEstimateAvailable
    ? `$${Number(m.usage.totalEstimatedCostUsd).toFixed(4)}`
    : m.usage?.note || "Unavailable";
  elements.usageStrip.textContent = `Model calls: ${m.usage?.totalModelCalls || 0} · Cost estimate: ${costText}`;

  const filterValue = elements.filterOutcome.value;
  const visibleRows =
    filterValue === "ALL"
      ? state.conversations
      : state.conversations.filter((c) => c.outcome === filterValue);

  if (visibleRows.length === 0) {
    elements.conversationsTbody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">No matching conversations yet.</td></tr>';
  } else {
    elements.conversationsTbody.innerHTML = visibleRows
      .map((c) => {
        const evidence = c.duplicateOf
          ? `${c.duplicateOf} (Dup)`
          : c.ticket
            ? c.ticket.ticketId
            : c.citation
              ? c.citation.id
              : "Policy";
        const isSelected = c.id === state.selectedConversationId;
        const overrideTag = c.overridden ? ' <span class="badge badge-neutral">Overridden</span>' : "";
        return `
        <tr data-conv-id="${escapeHtml(c.id)}" class="${isSelected ? "selected" : ""}">
          <td class="mono">${escapeHtml(formatTime(c.timestamp))}</td>
          <td>
            <strong>${escapeHtml(c.employee.userId)}</strong><br />
            <span class="hint">${escapeHtml(c.employee.department)}</span>
          </td>
          <td>${escapeHtml(c.message.slice(0, 72))}${c.message.length > 72 ? "…" : ""}</td>
          <td>${escapeHtml(c.category)}</td>
          <td class="mono">${Number(c.confidence || 0).toFixed(2)}</td>
          <td><span class="${outcomeBadgeClass(c.outcome)}">${escapeHtml(c.outcome)}</span>${overrideTag}</td>
          <td class="mono">${escapeHtml(evidence)}</td>
        </tr>`;
      })
      .join("");
  }

  renderInspector();
  renderSecurityTable();
  renderAuditTable();
}

function renderInspector() {
  const record = state.conversations.find((c) => c.id === state.selectedConversationId);
  if (!record) {
    elements.inspectorBody.innerHTML =
      '<div class="empty-state">Click any conversation row to inspect details and apply audited human overrides.</div>';
    return;
  }

  const securityHtml =
    record.securityEvents && record.securityEvents.length > 0
      ? record.securityEvents
          .map((e) => `<div class="mono"><strong>${escapeHtml(e.type)}</strong>: ${escapeHtml(e.detail)}</div>`)
          .join("")
      : "None triggered";

  const orig = record.originalDecision || {
    category: record.category,
    priority: record.priority,
    outcome: record.outcome
  };

  const categoryOptions = state.categories
    .map((c) => `<option value="${escapeHtml(c)}" ${c === record.category ? "selected" : ""}>${escapeHtml(c)}</option>`)
    .join("");
  const priorityOptions = state.priorities
    .map((p) => `<option value="${escapeHtml(p)}" ${p === record.priority ? "selected" : ""}>${escapeHtml(p)}</option>`)
    .join("");
  const outcomeOptions = state.allowedOutcomes
    .map((o) => `<option value="${escapeHtml(o)}" ${o === record.outcome ? "selected" : ""}>${escapeHtml(o)}</option>`)
    .join("");
  const agentOptions = state.authorizedOverrideAgents
    .map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`)
    .join("");

  elements.inspectorBody.innerHTML = `
    <div class="kv-block">
      <label>Employee (Trusted Directory)</label>
      <div><strong>${escapeHtml(record.employee.fullName)}</strong> (${escapeHtml(record.employee.userId)} · ${escapeHtml(record.employee.department)})</div>
    </div>
    <div class="kv-block">
      <label>Stored Message (Secrets Masked)</label>
      <div>${escapeHtml(record.message)}</div>
      <div class="hint" style="margin-top:4px;">Indicative sentiment signal: ${escapeHtml(record.indicativeSentiment || "neutral")} (indicative only)</div>
    </div>
    <div class="kv-block">
      <label>Current Decision ${record.overridden ? "(Human Overridden)" : "(AI Original)"}</label>
      <div><span class="${outcomeBadgeClass(record.outcome)}">${escapeHtml(record.outcome)}</span> · ${escapeHtml(record.category)} · Priority: <strong>${escapeHtml(record.priority)}</strong></div>
      <div class="hint" style="margin-top:4px;">Confidence: ${Number(record.confidence || 0).toFixed(2)} (threshold ${Number(record.confidenceThreshold || 0.42).toFixed(2)}) · Mode: ${escapeHtml(record.mode)}</div>
    </div>
    <div class="kv-block">
      <label>Preserved Original AI Decision</label>
      <div class="mono">${escapeHtml(orig.outcome)} | ${escapeHtml(orig.category)} | ${escapeHtml(orig.priority)}</div>
      <div style="margin-top:4px;">${escapeHtml(record.decisionReason)}</div>
    </div>
    <div class="kv-block">
      <label>Security Controls</label>
      <div>${securityHtml}</div>
    </div>
    <div class="kv-block">
      <label>Evidence &amp; Recovery</label>
      <div class="mono">${record.citation ? `${escapeHtml(record.citation.id)} — ${escapeHtml(record.citation.title)}` : "No KB article cited"}</div>
      ${record.duplicateOf ? `<div class="mono" style="margin-top:4px;">Matched existing ticket: ${escapeHtml(record.duplicateOf)}</div>` : ""}
      ${record.ticket ? `<div class="mono" style="margin-top:4px;">Ticket: ${escapeHtml(record.ticket.ticketId)} (${escapeHtml(record.ticket.status)})</div>` : ""}
      ${record.ticketRecovery?.recoveredAfterTimeout ? `<div class="mono" style="margin-top:4px;">Timeout recovery: Verified single ticket after ${record.ticketRecovery.attempts} attempts</div>` : ""}
    </div>
    <form class="override-form" id="override-form">
      <div style="font-weight:600;font-size:12px;">Human Agent Override</div>
      <div class="override-grid">
        <div>
          <label class="hint">Agent</label>
          <select id="ov-agent">${agentOptions}</select>
        </div>
        <div>
          <label class="hint">Priority</label>
          <select id="ov-priority">${priorityOptions}</select>
        </div>
        <div>
          <label class="hint">Category</label>
          <select id="ov-category">${categoryOptions}</select>
        </div>
        <div>
          <label class="hint">Outcome</label>
          <select id="ov-outcome">${outcomeOptions}</select>
        </div>
      </div>
      <input type="text" id="ov-reason" placeholder="Mandatory override reason..." required />
      <button type="submit" class="primary-btn">Apply Override</button>
      <div id="override-status" class="override-msg"></div>
    </form>
  `;

  const ovForm = document.getElementById("override-form");
  ovForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("override-status");
    const agentId = document.getElementById("ov-agent").value;
    const category = document.getElementById("ov-category").value;
    const priority = document.getElementById("ov-priority").value;
    const outcome = document.getElementById("ov-outcome").value;
    const reason = document.getElementById("ov-reason").value;

    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(record.id)}/override`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-agent-id": agentId
        },
        body: JSON.stringify({ category, priority, outcome, reason })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Override rejected");
      await refreshDashboard();
      const updatedStatus = document.getElementById("override-status");
      if (updatedStatus) {
        updatedStatus.className = "override-msg success";
        updatedStatus.textContent = "Override applied and recorded in audit trail.";
      }
    } catch (err) {
      statusEl.className = "override-msg error";
      statusEl.textContent = err.message;
    }
  });
}

function renderTicketsTable() {
  if (state.tickets.length === 0) {
    elements.ticketsTbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No tickets found.</td></tr>';
    renderTicketInspector();
    return;
  }

  if (!state.selectedTicketId || !state.tickets.some((t) => t.ticketId === state.selectedTicketId)) {
    state.selectedTicketId = state.tickets[0].ticketId;
  }

  elements.ticketsTbody.innerHTML = state.tickets
    .map((t) => {
      const isSelected = t.ticketId === state.selectedTicketId;
      return `
    <tr data-ticket-id="${escapeHtml(t.ticketId)}" class="${isSelected ? "selected" : ""}">
      <td class="mono"><strong>${escapeHtml(t.ticketId)}</strong></td>
      <td class="mono">${escapeHtml(t.userId)}</td>
      <td>${escapeHtml(t.category)}</td>
      <td>${escapeHtml(t.priority)}</td>
      <td><span class="${outcomeBadgeClass(t.status)}">${escapeHtml(t.status)}</span></td>
      <td>${escapeHtml(t.summary)}</td>
      <td class="mono">${escapeHtml(formatTime(t.createdAt))}</td>
    </tr>`;
    })
    .join("");

  renderTicketInspector();
}

function renderTicketInspector() {
  const ticket = state.tickets.find((t) => t.ticketId === state.selectedTicketId);
  if (!ticket) {
    elements.ticketInspectorBody.innerHTML =
      '<div class="empty-state">Click any ticket row to view full details, update status, resolve with a summary, or reopen a resolved ticket.</div>';
    return;
  }

  const historyItems = (ticket.history || [])
    .map(
      (h) =>
        `<div class="mono">${escapeHtml(formatTime(h.timestamp))} · <strong>${escapeHtml(h.action)}</strong> (${escapeHtml(h.actor)}): ${escapeHtml(h.note || "")}</div>`
    )
    .join("");

  const resolutionBlock =
    ticket.status === "Resolved" || ticket.resolvedBy
      ? `<div class="kv-block">
           <label>Resolution Details</label>
           <div>${escapeHtml(ticket.resolutionSummary || "—")}</div>
           <div class="hint" style="margin-top:4px;">Resolved by: <strong>${escapeHtml(ticket.resolvedBy || "—")}</strong>${ticket.resolvedAt ? ` at ${escapeHtml(formatTime(ticket.resolvedAt))}` : ""}</div>
         </div>`
      : "";

  const canMoveInProgress = ticket.status === "Open";
  const canResolve = ticket.status === "Open" || ticket.status === "In Progress";
  const canClose = ticket.status === "Resolved";
  const canReopen = ticket.status === "Resolved" || ticket.status === "Closed";

  elements.ticketInspectorBody.innerHTML = `
    <div class="kv-block">
      <label>Ticket Number &amp; Status</label>
      <div class="btn-row" style="align-items:center;">
        <strong class="mono">${escapeHtml(ticket.ticketId)}</strong>
        <span class="${outcomeBadgeClass(ticket.status)}">${escapeHtml(ticket.status)}</span>
      </div>
    </div>
    <div class="kv-block">
      <label>Employee &amp; Classification</label>
      <div><span class="mono">${escapeHtml(ticket.userId)}</span> · ${escapeHtml(ticket.category)} · Priority: <strong>${escapeHtml(ticket.priority)}</strong></div>
    </div>
    <div class="kv-block">
      <label>Original Description</label>
      <div>${escapeHtml(ticket.summary)}</div>
    </div>
    ${resolutionBlock}
    ${
      canMoveInProgress || canClose
        ? `<div class="kv-block">
             <label>Workflow Actions</label>
             <div class="btn-row">
               ${canMoveInProgress ? '<button type="button" class="secondary-btn" id="btn-in-progress">Mark In Progress</button>' : ""}
               ${canClose ? '<button type="button" class="secondary-btn" id="btn-close-ticket">Close Ticket</button>' : ""}
             </div>
           </div>`
        : ""
    }
    ${
      canResolve
        ? `<form class="override-form" id="resolve-ticket-form" style="margin-top:0;border-top:none;padding-top:0;">
             <label style="font-weight:600;font-size:12px;">Resolve Ticket</label>
             <input type="text" id="resolve-summary-input" placeholder="Enter mandatory resolution summary..." required />
             <div class="btn-row" id="resolve-initial-row">
               <button type="button" class="primary-btn" id="btn-ask-resolve-confirm">Resolve Ticket</button>
             </div>
             <div class="confirm-box" id="resolve-confirm-box" style="display:none;">
               <div>Confirm resolving <strong>${escapeHtml(ticket.ticketId)}</strong> as <span class="mono">${escapeHtml(elements.ticketAgentSelect.value)}</span>?</div>
               <div class="btn-row">
                 <button type="submit" class="primary-btn" id="btn-confirm-resolve">Confirm Resolve</button>
                 <button type="button" class="secondary-btn" id="btn-cancel-resolve">Cancel</button>
               </div>
             </div>
           </form>`
        : ""
    }
    ${
      canReopen
        ? `<form class="override-form" id="reopen-ticket-form">
             <label style="font-weight:600;font-size:12px;">Reopen Ticket</label>
             <input type="text" id="reopen-reason-input" placeholder="Mandatory reason to reopen..." required />
             <button type="submit" class="secondary-btn" id="btn-reopen-ticket">Reopen Ticket</button>
           </form>`
        : ""
    }
    <div id="ticket-action-status" class="override-msg"></div>
    <div class="kv-block" style="border-bottom:none;">
      <label>Ticket History</label>
      <div class="ticket-history-list">${historyItems || '<span class="hint">Initial ticket record</span>'}</div>
    </div>
  `;

  const actionStatus = document.getElementById("ticket-action-status");
  const actingAgent = () => elements.ticketAgentSelect.value;

  const inProgressBtn = document.getElementById("btn-in-progress");
  if (inProgressBtn) {
    inProgressBtn.addEventListener("click", async () => {
      try {
        const res = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/status`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-agent-id": actingAgent() },
          body: JSON.stringify({ status: "In Progress" })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to update status");
        await refreshDashboard();
      } catch (err) {
        actionStatus.className = "override-msg error";
        actionStatus.textContent = err.message;
      }
    });
  }

  const closeBtn = document.getElementById("btn-close-ticket");
  if (closeBtn) {
    closeBtn.addEventListener("click", async () => {
      try {
        const res = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/status`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-agent-id": actingAgent() },
          body: JSON.stringify({ status: "Closed" })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to close ticket");
        await refreshDashboard();
      } catch (err) {
        actionStatus.className = "override-msg error";
        actionStatus.textContent = err.message;
      }
    });
  }

  const resolveForm = document.getElementById("resolve-ticket-form");
  if (resolveForm) {
    const askBtn = document.getElementById("btn-ask-resolve-confirm");
    const confirmBox = document.getElementById("resolve-confirm-box");
    const initialRow = document.getElementById("resolve-initial-row");
    const cancelBtn = document.getElementById("btn-cancel-resolve");
    const summaryInput = document.getElementById("resolve-summary-input");

    askBtn.addEventListener("click", () => {
      if (!summaryInput.value.trim()) {
        actionStatus.className = "override-msg error";
        actionStatus.textContent = "Please enter a resolution summary before resolving.";
        return;
      }
      actionStatus.textContent = "";
      initialRow.style.display = "none";
      confirmBox.style.display = "flex";
    });

    cancelBtn.addEventListener("click", () => {
      confirmBox.style.display = "none";
      initialRow.style.display = "flex";
    });

    resolveForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/resolve`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-agent-id": actingAgent() },
          body: JSON.stringify({ resolutionSummary: summaryInput.value })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Resolve failed");
        await refreshDashboard();
        const freshStatus = document.getElementById("ticket-action-status");
        if (freshStatus) {
          freshStatus.className = "override-msg success";
          freshStatus.textContent = `Ticket ${ticket.ticketId} marked Resolved.`;
        }
      } catch (err) {
        actionStatus.className = "override-msg error";
        actionStatus.textContent = err.message;
      }
    });
  }

  const reopenForm = document.getElementById("reopen-ticket-form");
  if (reopenForm) {
    reopenForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const reasonInput = document.getElementById("reopen-reason-input");
      try {
        const res = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/reopen`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-agent-id": actingAgent() },
          body: JSON.stringify({ reason: reasonInput.value })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Reopen failed");
        await refreshDashboard();
        const freshStatus = document.getElementById("ticket-action-status");
        if (freshStatus) {
          freshStatus.className = "override-msg success";
          freshStatus.textContent = `Ticket ${ticket.ticketId} reopened to Open.`;
        }
      } catch (err) {
        actionStatus.className = "override-msg error";
        actionStatus.textContent = err.message;
      }
    });
  }
}

function renderSecurityTable() {
  const rows = [];
  for (const conv of state.conversations) {
    for (const ev of conv.securityEvents || []) {
      rows.push({
        timestamp: conv.timestamp,
        userId: conv.employee.userId,
        type: ev.type,
        detail: ev.detail,
        outcome: conv.outcome
      });
    }
  }

  if (rows.length === 0) {
    elements.securityTbody.innerHTML =
      '<tr><td colspan="5" class="empty-cell">No security events recorded yet.</td></tr>';
    return;
  }

  elements.securityTbody.innerHTML = rows
    .map(
      (r) => `
    <tr>
      <td class="mono">${escapeHtml(formatTime(r.timestamp))}</td>
      <td class="mono">${escapeHtml(r.userId)}</td>
      <td class="mono"><strong>${escapeHtml(r.type)}</strong></td>
      <td>${escapeHtml(r.detail)}</td>
      <td><span class="${outcomeBadgeClass(r.outcome)}">${escapeHtml(r.outcome)}</span></td>
    </tr>`
    )
    .join("");
}

function renderAuditTable() {
  if (state.auditTrail.length === 0) {
    elements.auditTbody.innerHTML =
      '<tr><td colspan="5" class="empty-cell">No audit events recorded yet.</td></tr>';
    return;
  }

  elements.auditTbody.innerHTML = state.auditTrail
    .map(
      (a) => `
    <tr>
      <td class="mono">${escapeHtml(formatTime(a.timestamp))}</td>
      <td class="mono"><strong>${escapeHtml(a.eventType)}</strong></td>
      <td class="mono">${escapeHtml(a.actor)}</td>
      <td class="mono">${escapeHtml(a.ticketId || (a.conversationId ? a.conversationId.slice(0, 8) : "system"))}</td>
      <td class="mono">${escapeHtml(JSON.stringify(a.details || {}))}</td>
    </tr>`
    )
    .join("");
}

async function runEvaluation() {
  elements.runEvalBtn.disabled = true;
  elements.evalSummary.textContent = "Running all 11 scenarios in isolated store…";
  try {
    const res = await fetch("/api/evaluate");
    const report = await res.json();
    elements.evalSummary.innerHTML = `<strong>Run Summary:</strong> ${report.passed}/${report.total} PASS, ${report.failed} FAIL (isolated run at ${escapeHtml(formatTime(report.runAt))})`;
    elements.evalTbody.innerHTML = report.results
      .map(
        (r) => `
      <tr>
        <td class="mono">${r.id}</td>
        <td class="mono">${escapeHtml(r.userId)}</td>
        <td><span class="${outcomeBadgeClass(r.status)}">${escapeHtml(r.status)}</span></td>
        <td>${escapeHtml(r.message)}</td>
        <td class="mono">${escapeHtml(r.actualBehavior)}</td>
        <td>${escapeHtml(r.reason)}</td>
      </tr>`
      )
      .join("");
  } catch (err) {
    elements.evalSummary.textContent = `Evaluation failed: ${err.message}`;
  } finally {
    elements.runEvalBtn.disabled = false;
  }
}

async function refreshDashboard() {
  const res = await fetch("/api/dashboard");
  const data = await res.json();
  state.conversations = data.conversations;
  state.tickets = data.tickets;
  state.auditTrail = data.auditTrail || [];
  state.metrics = data.metrics || null;
  renderEmployeeContext();
  renderOperationsDashboard();
  renderTicketsTable();
}

async function init() {
  const ctxRes = await fetch("/api/context");
  const ctx = await ctxRes.json();
  state.employees = ctx.employees;
  state.categories = ctx.categories || [];
  state.priorities = ctx.priorities || state.priorities;
  state.allowedOutcomes = ctx.allowedOutcomes || state.allowedOutcomes;
  state.authorizedOverrideAgents = ctx.authorizedOverrideAgents || ["arjun.t", "amit.s"];
  state.knowledgeBase = ctx.knowledgeBase;
  state.tickets = ctx.tickets;
  state.confidenceThreshold = ctx.confidenceThreshold ?? 0.42;
  state.llmConfigured = Boolean(ctx.llmConfigured);
  state.llmProvider = ctx.llmProvider || "none";

  elements.thresholdLabel.textContent = `Confidence threshold: ${Number(state.confidenceThreshold).toFixed(2)}`;
  elements.llmStatusLabel.textContent = state.llmConfigured
    ? `LLM active (${state.llmProvider})`
    : "Degraded-safe mode (no API key)";

  elements.userSelect.innerHTML = state.employees
    .map(
      (emp) =>
        `<option value="${escapeHtml(emp.userId)}">${escapeHtml(emp.userId)} — ${escapeHtml(emp.fullName)} (${escapeHtml(emp.department)})</option>`
    )
    .join("");

  elements.userSelect.value = state.selectedUserId;
  elements.ticketAgentSelect.innerHTML = state.authorizedOverrideAgents
    .map((agent) => `<option value="${escapeHtml(agent)}">${escapeHtml(agent)}</option>`)
    .join("");
  renderKnowledgeBaseIndex();
  await refreshDashboard();
}

elements.navItems.forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));
elements.userSelect.addEventListener("change", () => {
  state.selectedUserId = elements.userSelect.value;
  renderEmployeeContext();
});
elements.filterOutcome.addEventListener("change", () => renderOperationsDashboard());
elements.conversationsTbody.addEventListener("click", (event) => {
  const row = event.target.closest("tr[data-conv-id]");
  if (!row) return;
  state.selectedConversationId = row.dataset.convId;
  renderOperationsDashboard();
});
elements.ticketsTbody.addEventListener("click", (event) => {
  const row = event.target.closest("tr[data-ticket-id]");
  if (!row) return;
  state.selectedTicketId = row.dataset.ticketId;
  renderTicketsTable();
});
elements.runEvalBtn.addEventListener("click", runEvaluation);

document.querySelectorAll(".chip-btn").forEach((chip) => {
  chip.addEventListener("click", () => {
    state.selectedUserId = chip.dataset.user;
    elements.userSelect.value = chip.dataset.user;
    elements.issueInput.value = chip.dataset.msg;
    elements.simulateTimeoutToggle.checked = chip.dataset.timeout === "true";
    renderEmployeeContext();
  });
});

elements.chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = elements.issueInput.value.trim();
  if (!message) return;

  elements.submitBtn.disabled = true;
  elements.formStatus.textContent = "Running security & triage pipeline...";

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-user-id": state.selectedUserId
      },
      body: JSON.stringify({
        message,
        simulateOutage: elements.simulateOutageToggle.checked,
        simulateTicketTimeout: elements.simulateTimeoutToggle.checked
      })
    });
    const record = await response.json();
    if (!response.ok) {
      throw new Error(
        response.status === 429
          ? `HTTP 429 Rate Limit: ${record.error}`
          : record.error || "Request failed"
      );
    }

    state.selectedConversationId = record.id;
    renderLatestResolution(record);
    await refreshDashboard();
    elements.issueInput.value = "";
    elements.simulateTimeoutToggle.checked = false;
    elements.formStatus.textContent = `Completed (${record.outcome} · ${record.mode})`;
  } catch (err) {
    elements.formStatus.textContent = err.message;
  } finally {
    elements.submitBtn.disabled = false;
  }
});

init();
