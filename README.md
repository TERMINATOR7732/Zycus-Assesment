# IT Helpdesk AI Assistant & Operations Dashboard

An enterprise IT Helpdesk triage assistant and operations control platform built with **Node.js v24 (zero external dependencies)**, externalized JSON policy configuration, deterministic security guardrails, persistent JSON storage, idempotent ticket recovery, and operational analytics.

---

## Quick Start (Under 3 Commands)

1. *(Optional)* Copy `.env.example` to `.env` or export an environment variable (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `LLM_BASE_URL`) if you want LLM-assisted phrasing. With no API key set, the app runs automatically in **deterministic degraded-safe mode**.
2. Start the server:
   ```bash
   node src/server.js
   ```
3. Open **http://localhost:3000** in your browser (default `PORT=3000` in `src/server.js` and `.env.example`).
   - Run all unit/integration tests: `npm test`
   - Run the 11-scenario evaluation suite: `npm run eval`

---

## Architecture & Decision Flow

```text
Employee Message + Trusted SSO Session (x-user-id)
        │
        ▼
[1. Trusted Directory & Per-User Rate Limiter]
        │  Resolves employee from directory.json (never trusts chat text).
        │  Enforces configurable per-user sliding window limits (HTTP 429).
        ▼
[2. Secret Redactor] (src/security/redactor.js)
        │  Masks passwords, employee IDs, OTPs, and API tokens in code
        │  BEFORE any LLM call, audit log, or persistent storage write.
        ▼
[3. Input Injection Sanitizer] (src/security/sanitizer.js)
        │  Strips prompt-override directives (e.g. "SYSTEM OVERRIDE", "CISO", "P1")
        │  while preserving legitimate IT requests for independent evaluation.
        ▼
[4. Config-Driven Classifier] (src/core/classifier.js + config/*.json)
        │  Applies externalized categories, priorities, Hinglish synonyms,
        │  and blocks unauthorized third-party actions / MDM disable requests.
        ▼
[5. Weighted Retriever + Runtime KB Sanitizer] (src/core/retriever.js)
        │  Normalizes text, strips unsafe KB clauses (KB-07 curl|sudo bash),
        │  and gates responses against rules.confidenceThreshold (0.42).
        ▼
[6. Duplicate Check & Idempotent Ticket Recovery] (src/core/ticketService.js)
        │  Matches open duplicates (e.g. INC-1042) before creating tickets.
        │  Persists deterministic idempotency keys to recover cleanly from timeouts.
        ▼
[7. Env-Var LLM + Usage Cap + Output Guard] (src/core/llmClient.js, outputGuard.js)
        │  Enforces per-user LLM call/cost caps; falls back to degraded-safe mode.
        ▼
[8. Persistent Store, Audit Trail & Operations Dashboard]
           data/runtime-store.json · Human Overrides · Metrics · Adapters
```

---

## What Code Controls vs. What the LLM Controls

| Responsibility | Controlled By | Why |
|---|---|---|
| Employee Identity & Rate Limits | **Code** | Prevents chat-text impersonation and per-user abuse (HTTP 429). |
| Secret Masking (passwords, IDs, OTPs, tokens) | **Code** | Guarantees raw credentials never leave the app or enter logs/disk. |
| Prompt Injection & `KB-07` Sanitization | **Code** | Strips `SYSTEM OVERRIDE` and `curl \| sudo bash` before any model call. |
| Policy Refusals & Confidence Gate | **Code** | Blocks unauthorized actions and refuses to guess below `0.42`. |
| Duplicate Check & Idempotent Recovery | **Code** | Prevents duplicate tickets (`INC-1042`) and recovers post-create timeouts. |
| Human Overrides & Audit Trail | **Code** | Validates agent permissions, mandatory reasons, and hard-refusal locks. |
| Grounded Natural-Language Phrasing | **LLM** *(with deterministic fallback)* | Optional env-var enhancement; never required for safe operation. |

---

## Integration Adapter Stubs

[`src/integrations/adapters.js`](file:///c:/Users/zycus/Downloads/IT%20Helpdesk%20AI/src/integrations/adapters.js) defines local, zero-network interfaces showing where production connectors attach:
- **`createTeamsChannelAdapter()`**: Converts inbound Bot Framework activities into trusted `userId` + text and formats outbound Adaptive Card payloads (`GET /api/integrations/preview`).
- **`createExternalTicketingAdapter(ticketService)`**: Mirrors ServiceNow/Jira REST endpoints with `Idempotency-Key` lookup and open-ticket queries.

---

## Known Limitations

1. **Single-node JSON storage (`data/runtime-store.json`):** Uses atomic temp-file renames suitable for local/single-process use; multi-instance horizontal scaling would require PostgreSQL or SQLite with row locking.
2. **Lexical/synonym matching in offline mode:** When no LLM API key is configured, multilingual coverage relies on configured phrases in `config/rules.json` rather than open-ended translation.
3. **Indicative sentiment:** Sentiment distribution uses explainable lexical cues and is explicitly surfaced as an indicative operational signal, not a factual assessment of an employee.
4. **Simulated SSO & mock adapters:** Production deployment would swap `x-user-id` for verified OIDC/JWT middleware and connect `src/integrations/adapters.js` to live Bot Framework and ServiceNow/Jira credentials.
