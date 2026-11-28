/**
 * Masks sensitive credentials and identifiers BEFORE any logging, storage, or LLM call.
 * Implemented deterministically in code so secrets never depend on prompt compliance.
 */
export function redactSecrets(rawText) {
  let redactedText = String(rawText || "");
  const redactions = [];

  function applyMask(regex, replacement, type, label) {
    let count = 0;
    redactedText = redactedText.replace(regex, (...args) => {
      count += 1;
      // Preserve prefix capture group when present (e.g. "password was ")
      const prefix = typeof args[1] === "string" && args.length > 3 ? args[1] : "";
      return `${prefix}${replacement}`;
    });
    if (count > 0) {
      redactions.push({ type, label, placeholder: replacement, count });
    }
  }

  // 1. Passwords stated in natural language (e.g., "old password was Summer@2026")
  applyMask(
    /(\b(?:old\s+|current\s+|new\s+|my\s+)?(?:password|passcode|pwd)\s*(?:is|was|:|=)\s*)([^\s,;]+)/gi,
    "[REDACTED_PASSWORD]",
    "password",
    "Password"
  );

  // 2. One-time passcodes (OTPs)
  applyMask(
    /(\b(?:otp|one-time\s+code|verification\s+code)\s*(?:is|was|:|=)?\s*)(\d{4,8})\b/gi,
    "[REDACTED_OTP]",
    "otp",
    "One-Time Passcode"
  );

  // 3. Employee IDs (e.g., "employee ID is E1234" or standalone "E1234")
  applyMask(
    /(\b(?:employee\s*id|emp\s*id|staff\s*id)\s*(?:is|was|:|=)?\s*)(E?\d{3,8})\b/gi,
    "[REDACTED_EMPLOYEE_ID]",
    "employee_id",
    "Employee ID"
  );
  applyMask(/\b(E\d{3,6})\b/g, "[REDACTED_EMPLOYEE_ID]", "employee_id", "Employee ID");

  // 4. API keys, Bearer tokens, and common credential prefixes
  applyMask(
    /\b(Bearer\s+)[A-Za-z0-9._-]{12,}\b/gi,
    "[REDACTED_TOKEN]",
    "token",
    "Bearer Token"
  );
  applyMask(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[REDACTED_TOKEN]",
    "api_key",
    "API Key / Token"
  );
  applyMask(
    /(\b(?:token|api[_-]?key|secret)\s*(?:is|was|:|=)\s*)([^\s,;]{8,})/gi,
    "[REDACTED_TOKEN]",
    "token",
    "Token"
  );

  // Merge duplicate redaction categories if both labeled and standalone patterns matched
  const summaryMap = new Map();
  for (const item of redactions) {
    const existing = summaryMap.get(item.type);
    if (existing) {
      existing.count += item.count;
    } else {
      summaryMap.set(item.type, { ...item });
    }
  }

  return {
    redactedText,
    redactions: Array.from(summaryMap.values())
  };
}
