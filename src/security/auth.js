import crypto from "node:crypto";

export const SESSION_COOKIE_NAME = "helpdesk_session";

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

function hashPassword(plainPassword, saltHex = null) {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString("hex");
  return { salt, hash: derived };
}

function verifyPassword(plainPassword, salt, expectedHashHex) {
  if (!plainPassword || !salt || !expectedHashHex) return false;
  const candidateBuf = crypto.scryptSync(String(plainPassword), salt, 64);
  const expectedBuf = Buffer.from(expectedHashHex, "hex");
  if (candidateBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Parses HTTP Cookie header safely into a key-value map.
 */
export function parseCookies(cookieHeader = "") {
  const cookies = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

/**
 * Server-controlled authentication and session manager.
 * - Verifies Support Engineer password against scrypt hash derived from environment config.
 * - Stores only SHA-256 hashes of session tokens in memory (never plaintext tokens or passwords).
 * - Issues HttpOnly, SameSite=Lax cookies and validates expiry on every request.
 */
export function createAuthService({
  directory,
  store,
  supportAgentPassword = process.env.SUPPORT_AGENT_PASSWORD || "",
  sessionTtlMs = Number(process.env.SESSION_TTL_SECONDS || 28800) * 1000
}) {
  const sessions = new Map();
  const supportCredentials = supportAgentPassword
    ? hashPassword(supportAgentPassword)
    : null;

  function findDirectoryUser(userId) {
    return directory.find((entry) => entry.userId === userId) || null;
  }

  function login({ username, password = "", nowMs = Date.now() }) {
    const cleanUsername = String(username || "").trim();
    const user = findDirectoryUser(cleanUsername);

    if (!user) {
      store.appendAudit({
        eventType: "AUTH_LOGIN_FAILED",
        actor: cleanUsername || "unknown",
        details: { reason: "Unknown username" }
      });
      const err = new Error("Invalid username or credentials.");
      err.statusCode = 401;
      throw err;
    }

    if (user.isSupportAgent) {
      if (!supportCredentials) {
        store.appendAudit({
          eventType: "AUTH_LOGIN_FAILED",
          actor: user.userId,
          details: { reason: "Support agent password not configured in environment" }
        });
        const err = new Error(
          "Support Engineer login is not configured. Set SUPPORT_AGENT_PASSWORD in .env."
        );
        err.statusCode = 503;
        throw err;
      }

      if (!verifyPassword(password, supportCredentials.salt, supportCredentials.hash)) {
        store.appendAudit({
          eventType: "AUTH_LOGIN_FAILED",
          actor: user.userId,
          details: { reason: "Invalid Support Engineer password" }
        });
        const err = new Error("Invalid username or password.");
        err.statusCode = 401;
        throw err;
      }
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenDigest = hashToken(rawToken);
    const session = {
      sessionId: crypto.randomUUID(),
      userId: user.userId,
      fullName: user.fullName,
      department: user.department,
      role: user.role,
      isSupportAgent: Boolean(user.isSupportAgent),
      device: user.device,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: nowMs + sessionTtlMs
    };

    sessions.set(tokenDigest, session);

    store.appendAudit({
      eventType: "AUTH_LOGIN_SUCCESS",
      actor: user.userId,
      details: {
        role: user.role,
        isSupportAgent: Boolean(user.isSupportAgent),
        sessionId: session.sessionId
      }
    });

    return { rawToken, session: { ...session } };
  }

  function authenticateRequest(req, nowMs = Date.now()) {
    const cookies = parseCookies(req.headers?.cookie || "");
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return null;

    const tokenDigest = hashToken(rawToken);
    const session = sessions.get(tokenDigest);
    if (!session) return null;

    if (nowMs >= session.expiresAt) {
      sessions.delete(tokenDigest);
      store.appendAudit({
        eventType: "AUTH_SESSION_EXPIRED",
        actor: session.userId,
        details: { sessionId: session.sessionId }
      });
      return null;
    }

    return { ...session };
  }

  function logout(req) {
    const cookies = parseCookies(req.headers?.cookie || "");
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return false;

    const tokenDigest = hashToken(rawToken);
    const session = sessions.get(tokenDigest);
    if (session) {
      sessions.delete(tokenDigest);
      store.appendAudit({
        eventType: "AUTH_LOGOUT",
        actor: session.userId,
        details: { sessionId: session.sessionId }
      });
      return true;
    }
    return false;
  }

  function buildSessionCookie(rawToken) {
    const maxAgeSec = Math.max(1, Math.floor(sessionTtlMs / 1000));
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
  }

  function buildClearCookie() {
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  return {
    login,
    authenticateRequest,
    logout,
    buildSessionCookie,
    buildClearCookie
  };
}
