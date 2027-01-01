const authService = require("../services/authService");
const passwordResetService = require("../services/passwordResetService");

const SESSION_HEADER = "X-Orbit-Session-Id";

function readSessionId(req) {
  const sessionId = req.get(SESSION_HEADER);

  if (
    typeof sessionId !== "string" ||
    !sessionId.trim()
  ) {
    return null;
  }

  return sessionId.trim();
}

function readRefreshToken(req) {
  const refreshToken = req.body?.refreshToken;

  if (
    typeof refreshToken !== "string" ||
    !refreshToken.trim()
  ) {
    return null;
  }

  return refreshToken.trim();
}

function readBearer(req) {
  const authHeader =
    req.get("authorization") ||
    req.get("Authorization");

  if (
    typeof authHeader === "string" &&
    authHeader.startsWith("Bearer ")
  ) {
    return authHeader
      .slice("Bearer ".length)
      .trim();
  }

  return null;
}

function logRefreshEvent(
  req,
  outcome,
  details = {},
) {
  process.stdout.write(
    `${JSON.stringify({
      event: "auth_refresh",
      outcome,
      status: details.status,
      reason: details.reason,
      hasRefreshToken: Boolean(
        readRefreshToken(req),
      ),
      hasSessionId: Boolean(
        readSessionId(req),
      ),
    })}\n`,
  );
}

/*
 * LOGIN
 *
 * Creates a completely independent
 * authentication session for this tab/window.
 *
 * The frontend stores:
 * - accessToken -> memory
 * - refreshToken -> sessionStorage
 * - sessionId -> sessionStorage
 */
async function login(req, res, next) {
  try {
    const { email, password, trustDevice } =
      req.body || {};

    if (!email || !password) {
      return res.status(400).json({
        error: "Email and password required",
      });
    }

    const result =
      await authService.loginWithPassword({
        email: String(email)
          .trim()
          .toLowerCase(),

        password,

        trusted: trustDevice === true,

        userAgent:
          req.get("user-agent") || null,

        ipAddress:
          req.ip || null,
      });

    return res.json({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      sessionId: result.sessionId,
      user: result.user,
    });
  } catch (err) {
    // The code lets the sign-in page show its locked screen.
    if (err.code === "ACCOUNT_LOCKED") {
      return res.status(err.status).json({
        error: err.message,
        code: err.code,
      });
    }

    next(err);
  }
}

/*
 * REFRESH
 *
 * No browser-wide cookie is used.
 *
 * The frontend sends:
 * - refreshToken
 * - X-Orbit-Session-Id
 *
 * This allows each browser tab/window
 * to maintain its own authentication session.
 */
async function refresh(req, res, next) {
  try {
    const refreshToken =
      readRefreshToken(req);

    const sessionId =
      readSessionId(req);

    logRefreshEvent(req, "started");

    if (!refreshToken) {
      return res.status(401).json({
        error: "Refresh token required",
      });
    }

    if (!sessionId) {
      return res.status(401).json({
        error: "Session ID required",
      });
    }

    const result =
      await authService.refreshSession({
        refreshToken,
        sessionId,

        userAgent:
          req.get("user-agent") || null,

        ipAddress:
          req.ip || null,
      });

    logRefreshEvent(req, "succeeded", {
      status: 200,
    });

    return res.json({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      sessionId: result.sessionId,
      user: result.user,
    });
  } catch (err) {
    logRefreshEvent(req, "failed", {
      status: err.status || 500,
      reason: err.code || err.message,
    });

    /*
     * The session was ended from another device, or
     * the account was locked for inactivity.
     * Same status and error text as any refused
     * refresh, plus a code the client uses to tell
     * the member why they were signed out. Old
     * clients ignore the extra field.
     */
    if (err.code === "SESSION_REVOKED" || err.code === "ACCOUNT_LOCKED") {
      return res.status(401).json({
        error: err.message,
        code: err.code,
      });
    }

    return next(err);
  }
}

/*
 * LOGOUT
 *
 * Only the CURRENT session is revoked.
 *
 * It does NOT revoke other users/tabs.
 */
async function logout(req, res, next) {
  try {
    const refreshToken =
      readRefreshToken(req);

    const bearerToken =
      readBearer(req);

    const sessionId =
      readSessionId(req);

    await authService.logoutSession({
      refreshToken,
      bearerToken,
      sessionId,
    });

    return res.json({
      success: true,
    });
  } catch (err) {
    return next(err);
  }
}

/*
 * LOGOUT ALL
 *
 * Explicitly logs the current user out
 * from every active Orbit session.
 */
async function logoutAll(
  req,
  res,
  next,
) {
  try {
    await authService.logoutAllSessions(
      req.user.id,
    );

    return res.json({
      success: true,
    });
  } catch (err) {
    return next(err);
  }
}

/*
 * ACTIVE SESSIONS
 *
 * The "current" session in the four handlers below is
 * req.user.sessionId: the `sid` of the access token the auth
 * middleware verified. It is the same value the client sends
 * as X-Orbit-Session-Id, but it cannot be forged.
 *
 * Every query is limited to req.user.id, so a member can only
 * ever see or end their own sessions.
 */
async function listSessions(
  req,
  res,
  next,
) {
  try {
    const result =
      await authService.listSessions(
        req.user.id,
        req.user.sessionId,
      );

    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

/*
 * SIGN OUT ONE SESSION
 *
 * 404 for a session that is not the member's own.
 * 400 for the current session (use logout).
 */
async function revokeSession(
  req,
  res,
  next,
) {
  try {
    await authService.revokeSession(
      req.user.id,
      req.params.sessionId,
      req.user.sessionId,
    );

    return res.json({
      success: true,
    });
  } catch (err) {
    return next(err);
  }
}

/*
 * SIGN OUT ONE GROUPED ENTRY
 *
 * body: { sessionIds: [...] }
 */
async function revokeSessionGroup(
  req,
  res,
  next,
) {
  try {
    const result =
      await authService.revokeSessionGroup(
        req.user.id,
        req.body?.sessionIds,
        req.user.sessionId,
      );

    return res.json({
      success: true,
      revoked: result.revoked,
      skippedCurrent: result.skippedCurrent,
    });
  } catch (err) {
    return next(err);
  }
}

/*
 * SIGN OUT ALL OTHER DEVICES
 *
 * Every session of the member except the current one.
 */
async function logoutOthers(
  req,
  res,
  next,
) {
  try {
    const result =
      await authService.logoutOtherSessions(
        req.user.id,
        req.user.sessionId,
      );

    return res.json({
      success: true,
      revoked: result.revoked.length,
    });
  } catch (err) {
    return next(err);
  }
}

/*
 * CURRENT USER
 */
async function me(req, res, next) {
  try {
    const profile =
      await authService.getProfile(
        req.user.id,
      );

    if (!profile) {
      return res.status(404).json({
        error: "User not found",
      });
    }

    return res.json(profile);
  } catch (err) {
    next(err);
  }
}

/*
 * UPDATE PROFILE
 */
async function updateProfile(
  req,
  res,
  next,
) {
  try {
    /*
     * A password change signs out every session
     * except this one.
     */
    const user =
      await authService.updateProfile(
        req.user.id,
        req.body || {},
        {
          currentSessionId:
            req.user.sessionId,
        },
      );

    return res.json({
      success: true,
      user,
    });
  } catch (err) {
    next(err);
  }
}

/*
 * DELETE ACCOUNT
 *
 * authService.deleteAccount()
 * already revokes all sessions.
 */
async function deleteAccount(
  req,
  res,
  next,
) {
  try {
    await authService.verifyCurrentPassword(
      req.user.id,
      req.body?.current_password,
    );

    await authService.deleteAccount(
      req.user.id,
    );

    return res.json({
      success: true,
    });
  } catch (err) {
    next(err);
  }
}

/*
 * FORGOT PASSWORD: send a code.
 *
 * Answers straight away, the same way for every email, and
 * does the lookup and sending afterwards. So neither the
 * answer nor its timing shows whether the email has an
 * account, and a slow mailserver never slows the page.
 */
const FORGOT_PASSWORD_MESSAGE =
  "If this email has an Orbit account, we've sent a 6-digit code to it.";

async function forgotPassword(req, res) {
  const email = req.body?.email;

  if (
    typeof email !== "string" ||
    !email.trim() ||
    email.length > 255 ||
    !email.includes("@")
  ) {
    return res.status(400).json({
      error: "Enter your email address",
    });
  }

  res.json({
    ok: true,
    message: FORGOT_PASSWORD_MESSAGE,
  });

  passwordResetService
    .requestReset({
      email,
      ipAddress: req.ip || null,
    })
    .catch((err) => {
      console.error(
        "[password-reset] request failed:",
        err?.message,
      );
    });
}

/*
 * FORGOT PASSWORD: code + new password.
 */
async function resetPassword(req, res, next) {
  try {
    const { email, code, password } =
      req.body || {};

    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      (typeof code !== "string" &&
        typeof code !== "number")
    ) {
      return res.status(400).json({
        error: "Email, code and new password are required",
      });
    }

    await passwordResetService.resetPassword({
      email,
      code: String(code),
      password,
    });

    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  login,
  forgotPassword,
  resetPassword,
  refresh,
  logout,
  logoutAll,
  listSessions,
  revokeSession,
  revokeSessionGroup,
  logoutOthers,
  me,
  updateProfile,
  deleteAccount,
};