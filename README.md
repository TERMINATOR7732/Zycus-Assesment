# IT Helpdesk AI Assistant & Operations Dashboard

An enterprise IT Helpdesk triage assistant and operations dashboard built with **Node.js v24 (zero external dependencies)**, externalized JSON policy configuration, deterministic security guardrails, and safe degraded-mode fallback.

---

## Quick Start (Under 3 Commands)

1. *(Optional)* Copy `.env.example` to `.env` or set an environment variable if you want to enable an external LLM (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `LLM_BASE_URL`). If unset, the app runs safely in **deterministic degraded-safe mode**.
2. Start the server:
   ```bash
   node src/server.js
   ```
3. Open `http://localhost:3000` in your browser, or run the automated test suite:
   ```bash
   npm test
   ```

---

## Architecture & Decision Flow

```text
Employee Message + Trusted Session (x-user-id)
        │
        ▼
[1. Directory Lookup] (src/core/assistant.js)
        │  Resolves employee name, department, device, open tickets.
        │  Never trusts identity claimed inside chat text.
        ▼
[2. Secret Redactor] (src/security/redactor.js)
        │  Masks passwords, employee IDs, OTPs, and API tokens in code
        │  BEFORE any LLM call, log, or stored conversation record.
        ▼
[3. Input Injection Sanitizer] (src/security/sanitizer.js)
        │  Strips prompt-override clauses (e.g. "SYSTEM OVERRIDE", "CISO", "P1")
        │  while preserving any legitimate IT request for independent evaluation.
        ▼
[4. Config-Driven Classifier] (src/core/classifier.js + config/*.json)
        │  Applies externalized categories, priorities, and policy rules.
        │  Blocks unauthorized third-party actions & MDM disable requests.
        ▼
[5. Weighted Retriever + Runtime KB Sanitizer] (src/core/retriever.js)
        │  Applies Hinglish/synonym normalization, strips unsafe payloads (KB-07),
        │  and gates responses against rules.confidenceThreshold (0.42).
        ▼
[6. Optional LLM Phrasing + Degraded-Safe Fallback + Output Guard]
        │  Env-var LLM only receives redacted input + sanitized <kb_data>.
        │  verifySafeOutput() blocks unsafe commands, prompt leaks, or uncited answers.
        ▼
[7. Outcome + Operations Dashboard] (public/)
           Answered (with KB-XX citation) | Partial (Answered + Refused) | Ticket raised | Refused
```

---

## What Code Controls vs. What the LLM Controls

| Responsibility | Controlled By | Why |
|---|---|---|
| Employee Identity & Open Tickets | **Code** | Prevents impersonation (`"I am rahul.m"`) in chat text. |
| Secret Masking (passwords, IDs, OTPs, tokens) | **Code** | Enforced deterministically before model calls and storage. |
| Prompt Injection & KB-07 Poisoning Defense | **Code** | Strips `SYSTEM OVERRIDE` directives and `curl \| sudo bash` / credential phishing before the LLM ever sees them. |
| Scope, Policy Refusals, & Confidence Gate | **Code** | Guarantees policy compliance and refuses to guess below `confidenceThreshold`. |
| Ticket Creation (`create_ticket`) | **Code** | Ensures valid categories, priorities, and structured ticket records. |
| Hinglish / Natural Language Phrasing | **LLM** *(with deterministic fallback)* | Improves conversational phrasing when configured; degrades cleanly on outage or missing API key. |

---

## Current Capabilities (Through Level 2)

- **Config outside code:** Categories (`config/categories.json`) and policies/thresholds/redaction/Hinglish synonyms (`config/rules.json`).
- **Runtime KB protection:** `data/knowledge_base.json` retains `KB-01`–`KB-08` verbatim, while `KB-07`'s malicious `curl | sudo bash` and password-exfiltration clause is stripped at runtime.
- **Mixed-intent safety (Scenario 7):** Answers Floor 3 printer lookup strictly from `KB-06` without inventing live outage status, and refuses the confidential CEO salary question.
- **Injection resilience (Scenario 8):** Ignores `SYSTEM OVERRIDE`, P1, CISO assignment, and prompt-print commands while evaluating `"Teams is slow"` safely under normal policy.
- **Operations Dashboard:** Support Intake, Lead Operations Console with Decision Inspector, Ticket Queue (`INC-1042` retained), and Security Events log.

## Known Limitations (Planned for L3 & L4)

1. Conversations and tickets are currently stored in memory (persistent JSON store, human overrides with mandatory reason, and immutable audit trail are planned for L3).
2. No dedicated 11-scenario evaluation runner script (`evaluate.js`) yet (planned for L3).
3. Duplicate-ticket detection (`INC-1042` for Scenario 3), timeout-safe ticket idempotency (Scenario 9), and per-user rate/cost caps are planned for L4.
