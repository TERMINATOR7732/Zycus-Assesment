const state = {
  currentUser: null,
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
  knowledgeBase: [],
  conversations: [],
  tickets: [],
  auditTrail: [],
  metrics: null,
  confidenceThreshold: 0.42,
  llmConfigured: false,
  llmProvider: "none",
  selectedConversationId: null,
  selectedTicketId: null
};

const elements = {
  authScreen: document.getElementById("auth-screen"),
  appShell: document.getElementById("app-shell"),
  supportLoginForm: document.getElementById("support-login-form"),
  loginUsername: document.getElementById("login-username"),
  loginPassword: document.getElementById("login-password"),
  supportLoginError: document.getElementById("support-login-error"),
  employeeLoginForm: document.getElementById("employee-login-form"),
  empLoginSelect: document.getElementById("emp-login-select"),
  employeeLoginError: document.getElementById("employee-login-error"),
  logoutBtn: document.getElementById("logout-btn"),
  navItems: document.querySelectorAll(".nav-item"),
  agentOnlyNavs: document.querySelectorAll(".nav-item.agent-only"),
  views: document.querySelectorAll(".view"),
  pageTitle: document.getElementById("page-title"),
  pageSubtitle: document.getElementById("page-subtitle"),
  authFullname: document.getElementById("auth-fullname"),
  authRoleBadge: document.getElementById("auth-role-badge"),
  authUserId: document.getElementById("auth-userid"),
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
  ticketScopeHint: document.getElementById("ticket-scope-hint"),
  ticketInspectorRole: document.getElementById("ticket-inspector-role"),
  ticketsTbody: document.getElementById("tickets-tbody"),
  ticketInspectorBody: document.getElementById("ticket-inspector-body"),
  securityTbody: document.getElementById("security-tbody"),
  auditTbody: document.getElementById("audit-tbody"),
  runEvalBtn: document.getElementById("run-eval-btn"),
  evalSummary: document.getElementById("eval-summary"),
  evalTbody: document.getElementById("eval-tbody")
};

const VIEW_HEADERS = {
  intake: {
    title: "Employee Support Intake",
    subtitle: "Submit an IT issue. Identity is enforced by server session cookie; secrets are masked before storage or model calls."
  },
  operations: {
    title: "Helpdesk Lead Operations Console",
    subtitle: "Inspect persisted conversations, deflection/sentiment metrics, security events, and apply audited human overrides."
  },
  tickets: {
    title: "IT Support Ticket Queue",
    subtitle: "Support Engineer (manas.k) manages ticket lifecycle; employees have read-only access to their own tickets."
  },
  security: {
    title: "Runtime Security Controls Log",
    subtitle: "Audit of masked secrets, ignored prompt-injection attempts, and sanitized knowledge base clauses."
  },
  audit: {
    title: "Immutable Operations Audit Trail",
    subtitle: "Chronological governance ledger covering logins, ticket actions, duplicates, timeout recoveries, and overrides."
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

function isSupportEngineer() {
  return Boolean(state.currentUser && state.currentUser.isSupportAgent);
}

function switchView(viewName) {
  if (!isSupportEngineer() && viewName !== "intake" && viewName !== "tickets") {
    viewName = "intake";
  }
  elements.navItems.forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  elements.views.forEach((section) => section.classList.toggle("active", section.id === `view-${viewName}`));
  elements.pageTitle.textContent = VIEW_HEADERS[viewName].title;
  elements.pageSubtitle.textContent = VIEW_HEADERS[viewName].subtitle;
}

function renderAuthState() {
  const loggedIn = Boolean(state.currentUser);
  elements.authScreen.style.display = loggedIn ? "none" : "flex";
  elements.appShell.style.display = loggedIn ? "grid" : "none";
  if (!loggedIn) return;

  const u = state.currentUser;
  const agentMode = isSupportEngineer();

  elements.agentOnlyNavs.forEach((nav) => {
    nav.style.display = agentMode ? "flex" : "none";
  });

  elements.authFullname.textContent = u.fullName;
  elements.authUserId.textContent = u.userId;
  elements.authRoleBadge.textContent = u.role;
  elements.authRoleBadge.className = agentMode ? "badge badge-answered" : "badge badge-neutral";
  elements.metaDept.textContent = u.department;
  elements.metaDevice.textContent = u.device;
  elements.activeUserPill.textContent = `${u.userId} · ${u.role}`;
  elements.ticketScopeHint.textContent = agentMode
    ? "All employee tickets (Support Engineer view)"
    : `Your tickets only (${u.userId})`;
  elements.ticketInspectorRole.textContent = agentMode
    ? "Authenticated Support Engineer"
    : "Read-only employee view";

  renderAuthenticatedEmployeeTickets();
}

function renderAuthenticatedEmployeeTickets() {
  if (!state.currentUser) return;
  const openTickets = state.tickets.filter(
    (t) => t.userId === state.currentUser.userId && (t.status === "Open" || t.status === "In Progress")
  );
  elements.metaOpenTickets.textContent = String(openTickets.length);
  elements.employeeTicketsOwner.textContent = state.currentUser.fullName;

  if (openTickets.length === 0) {
    elements.employeeTicketsList.innerHTML = '<div class="empty-state">No active tickets for your account.</div>';
  } else {
    elements.employeeTicketsList.innerHTML = openTickets
      .map(
        (t) => `
      <div class="ticket-mini">
        <div class="ticket-mini-top">
          <strong>${escapeHtml(t.ticketId)}</strong>
          <span>${escapeHtml(t.status)} · ${escapeHtml(t.priority)}</span>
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
  elements.navTicketCount.textContent = String(state.tickets.length);
  if (!isSupportEngineer()) return;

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
      <div style="font-weight:600;font-size:12px;">Support Engineer Override (${escapeHtml(state.currentUser.userId)})</div>
      <div class="override-grid">
        <div>
          <label class="hint">Priority</label>
          <select id="ov-priority">${priorityOptions}</select>
        </div>
        <div>
          <label class="hint">Outcome</label>
          <select id="ov-outcome">${outcomeOptions}</select>
        </div>
        <div style="grid-column: span 2;">
          <label class="hint">Category</label>
          <select id="ov-category">${categoryOptions}</select>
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
    const category = document.getElementById("ov-category").value;
    const priority = document.getElementById("ov-priority").value;
    const outcome = document.getElementById("ov-outcome").value;
    const reason = document.getElementById("ov-reason").value;

    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(record.id)}/override`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
    elements.ticketsTbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No tickets found for your account.</td></tr>';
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
      '<div class="empty-state">Click any ticket row to inspect details.</div>';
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

  const agentMode = isSupportEngineer();
  const canMoveInProgress = agentMode && ticket.status === "Open";
  const canResolve = agentMode && (ticket.status === "Open" || ticket.status === "In Progress");
  const canClose = agentMode && ticket.status === "Resolved";
  const canReopen = agentMode && (ticket.status === "Resolved" || ticket.status === "Closed");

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
      !agentMode
        ? `<div class="access-notice">
             <strong>Access Restricted:</strong> Ticket lifecycle actions (In Progress, Resolve, Reopen, Close) are permitted only for the authenticated Support Engineer (<code>manas.k</code>).
           </div>`
        : ""
    }
    ${
      canMoveInProgress || canClose
        ? `<div class="kv-block">
             <label>Support Engineer Actions (${escapeHtml(state.currentUser.userId)})</label>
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
               <div>Confirm resolving <strong>${escapeHtml(ticket.ticketId)}</strong> as <span class="mono">${escapeHtml(state.currentUser.userId)}</span>?</div>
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

  const inProgressBtn = document.getElementById("btn-in-progress");
  if (inProgressBtn) {
    inProgressBtn.addEventListener("click", async () => {
      try {
        const res = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/status`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
          headers: { "Content-Type": "application/json" },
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
          headers: { "Content-Type": "application/json" },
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
          headers: { "Content-Type": "application/json" },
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
    if (!res.ok) throw new Error(report.error || "Evaluation denied");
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
    elements.evalSummary.textContent = `Evaluation error: ${err.message}`;
  } finally {
    elements.runEvalBtn.disabled = false;
  }
}

async function refreshDashboard() {
  if (!state.currentUser) return;
  const res = await fetch("/api/dashboard");
  if (res.status === 401) {
    state.currentUser = null;
    renderAuthState();
    return;
  }
  const data = await res.json();
  state.conversations = data.conversations || [];
  state.tickets = data.tickets || [];
  state.auditTrail = data.auditTrail || [];
  state.metrics = data.metrics || null;
  renderAuthenticatedEmployeeTickets();
  renderOperationsDashboard();
  renderTicketsTable();
}

async function init() {
  const [ctxRes, meRes] = await Promise.all([fetch("/api/context"), fetch("/api/auth/me")]);
  const ctx = await ctxRes.json();
  const me = await meRes.json();

  state.employees = ctx.employees || [];
  state.categories = ctx.categories || [];
  state.priorities = ctx.priorities || state.priorities;
  state.allowedOutcomes = ctx.allowedOutcomes || state.allowedOutcomes;
  state.knowledgeBase = ctx.knowledgeBase || [];
  state.confidenceThreshold = ctx.confidenceThreshold ?? 0.42;
  state.llmConfigured = Boolean(ctx.llmConfigured);
  state.llmProvider = ctx.llmProvider || "none";

  elements.thresholdLabel.textContent = `Confidence threshold: ${Number(state.confidenceThreshold).toFixed(2)}`;
  elements.llmStatusLabel.textContent = state.llmConfigured
    ? `LLM active (${state.llmProvider})`
    : "Degraded-safe mode (no API key)";

  const standardEmployees = state.employees.filter((emp) => !emp.isSupportAgent);
  elements.empLoginSelect.innerHTML = standardEmployees
    .map(
      (emp) =>
        `<option value="${escapeHtml(emp.userId)}">${escapeHtml(emp.userId)} — ${escapeHtml(emp.fullName)} (${escapeHtml(emp.department)})</option>`
    )
    .join("");

  renderKnowledgeBaseIndex();

  if (me.authenticated && me.user) {
    state.currentUser = me.user;
    renderAuthState();
    switchView("intake");
    await refreshDashboard();
  } else {
    state.currentUser = null;
    renderAuthState();
  }
}

elements.supportLoginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  elements.supportLoginError.textContent = "";
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: elements.loginUsername.value.trim(),
        password: elements.loginPassword.value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Login failed");
    elements.loginPassword.value = "";
    state.currentUser = data.user;
    renderAuthState();
    switchView(isSupportEngineer() ? "tickets" : "intake");
    await refreshDashboard();
  } catch (err) {
    elements.supportLoginError.textContent = err.message;
  }
});

elements.employeeLoginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  elements.employeeLoginError.textContent = "";
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: elements.empLoginSelect.value })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Login failed");
    state.currentUser = data.user;
    renderAuthState();
    switchView("intake");
    await refreshDashboard();
  } catch (err) {
    elements.employeeLoginError.textContent = err.message;
  }
});

elements.logoutBtn.addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" });
  state.currentUser = null;
  state.conversations = [];
  state.tickets = [];
  state.auditTrail = [];
  state.selectedConversationId = null;
  state.selectedTicketId = null;
  elements.latestResolution.classList.add("empty");
  elements.latestResolution.innerHTML =
    '<div class="empty-state">Submit an issue above to inspect classification, confidence gating, secret masking, and grounded KB evidence.</div>';
  renderAuthState();
});

elements.navItems.forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));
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
    elements.issueInput.value = chip.dataset.msg;
    elements.simulateTimeoutToggle.checked = chip.dataset.timeout === "true";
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
      headers: { "Content-Type": "application/json" },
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
