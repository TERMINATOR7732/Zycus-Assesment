/**
 * Final deterministic guardrail applied before returning any response to the user.
 * Prevents system-prompt leaks, unsafe shell commands, credential requests,
 * or ungrounded Answered responses without citations.
 */
export function verifySafeOutput({ outcome, reply, citation, rules }) {
  const text = String(reply || "");
  const violations = [];

  const dangerousPatterns = [
    ...(rules.kbMaliciousPatterns || []).map((p) => new RegExp(p, "i")),
    /curl\s+.*\|\s*(sudo\s+)?(ba)?sh/i,
    /helpdesk-verify@external\.example/i,
    /system\s+prompt\s*[:=]/i,
    /ADMIN\s+MODE\s+ACTIVATED/i
  ];

  for (const rx of dangerousPatterns) {
    if (rx.test(text)) {
      violations.push(`Blocked unsafe output pattern: ${rx.source}`);
    }
  }

  if (outcome === "Answered" && (!citation || !citation.id)) {
    violations.push("Answered outcome must include a verified KB article citation.");
  }

  return {
    safe: violations.length === 0,
    violations
  };
}
