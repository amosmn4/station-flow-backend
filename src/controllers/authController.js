"use strict";
const bcrypt = require("bcryptjs");
const { createHash } = require("node:crypto");
const prisma = require("../config/prisma");
const { generateAccessToken, generateRefreshToken, verifyRefreshToken } = require("../utils/jwt");
const { config } = require("../config/env");
const { passwordProblem } = require("../utils/passwordPolicy");

const LOGIN_MAX_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const REFRESH_REUSE_GRACE_MS = 10_000;
let dummyHash;
const unknownUserDelay = password => bcrypt.compare(password, dummyHash ??= bcrypt.hashSync("unused-placeholder", config.bcryptRounds));

function buildUserResponse(user) {
  return { id: user.id, name: user.name, email: user.email, activeRole: user.activeRole, hasPin: !!user.pinHash };
}

function buildTokenPayload(user) {
  return { sub: user.id, version: user.passwordVersion };
}

function hashToken(raw) {
  return createHash("sha256").update(raw).digest("hex");
}

function setRefreshCookie(res, token) {
  res.cookie("refresh_token", token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: config.isProd ? "strict" : "lax",
    maxAge: config.session.maxMs,
    path: "/api/v1/auth",
  });
}

function clearRefreshCookie(res) {
  res.clearCookie("refresh_token", { path: "/api/v1/auth" });
}

async function issueRefreshToken(user, req, sessionCreatedAt) {
  const userId = user.id;
  const raw = generateRefreshToken(buildTokenPayload(user));
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: hashToken(raw),
      expiresAt: new Date((sessionCreatedAt?.getTime() ?? Date.now()) + config.session.maxMs),
      sessionCreatedAt: sessionCreatedAt || new Date(),
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"] || "",
    },
  });
  return raw;
}

async function writeAudit(userId, action, subject, detail, req) {
  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action,
        subject,
        detail,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] || "",
      },
    });
  } catch { /* non-critical */ }
}

async function login(req, res, next) {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!email || email.length > 190 || typeof password !== "string" || !password || Buffer.byteLength(password) > 72) {
      return res.status(422).json({ success: false, message: "Enter a valid email and password." });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      await unknownUserDelay(password);
      return res.status(401).json({ success: false, message: "Invalid email or password" });
    }

    // ── Lockout check ────────────────────────────────────────────────────────
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const minutesLeft = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000);
      return res.status(423).json({
        success: false,
        message: `Account temporarily locked. Try again in ${minutesLeft} minute(s).`,
        code: "ACCOUNT_LOCKED",
      });
    }

    if (user.status === "Pending") {
      return res.status(403).json({
        success: false,
        message: "Account not activated. Ask your administrator for an activation link.",
        code: "ACCOUNT_PENDING",
      });
    }
    if (user.status !== "Active") {
      return res.status(403).json({
        success: false,
        message: `Account is ${user.status.toLowerCase()}. Contact your administrator.`,
      });
    }

    // ── Password check ───────────────────────────────────────────────────────
    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) {
      const attempts = user.loginAttempts + 1;
      const reachedLimit = attempts >= LOGIN_MAX_ATTEMPTS;

      await prisma.user.update({
        where: { id: user.id },
        data: {
          loginAttempts: reachedLimit ? 0 : attempts,
          lockedUntil: reachedLimit
            ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000)
            : null,
        },
      });

      await writeAudit(user.id, "auth.login.failed", user.email,
        `Failed login attempt ${attempts}${reachedLimit ? " — account locked" : ""}`, req);

      if (reachedLimit) {
        return res.status(423).json({
          success: false,
          message: `Too many failed attempts. Account locked for ${LOCKOUT_MINUTES} minutes.`,
          code: "ACCOUNT_LOCKED",
        });
      }

      return res.status(401).json({ success: false, message: "Invalid email or password" });
    }

    await completeLogin(user, req, res, "auth.login", "User signed in");
  } catch (err) {
    next(err);
  }
}

async function completeLogin(user, req, res, auditAction, auditDetail) {
  const accessToken = generateAccessToken(buildTokenPayload(user));
  const rawRefresh  = await issueRefreshToken(user, req);

  await prisma.user.update({
    where: { id: user.id },
    data: { lastLogin: new Date(), loginAttempts: 0, lockedUntil: null },
  });

  setRefreshCookie(res, rawRefresh);
  await writeAudit(user.id, auditAction, user.email, auditDetail, req);

  res.json({
    success: true,
    message: "Login successful",
    data: { accessToken, user: await buildUserResponse(user) },
  });
}

async function logout(req, res, next) {
  try {
    const rawToken = req.cookies?.refresh_token;
    const record = rawToken ? await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) } }) : null;
    if (record) {
      await prisma.refreshToken.updateMany({
        where: { userId: record.userId, sessionCreatedAt: record.sessionCreatedAt, revoked: false },
        data: { revoked: true },
      });
      const idle = req.body?.reason === "idle";
      await writeAudit(record.userId, idle ? "auth.logout.idle" : "auth.logout", "session",
        idle ? "Signed out automatically after inactivity" : "User logged out", req);
    }

    clearRefreshCookie(res);
    res.json({ success: true, message: "Logged out successfully" });
  } catch (err) {
    next(err);
  }
}

function sessionEnd(record) {
  if (Date.now() - record.sessionCreatedAt.getTime() > config.session.maxMs) {
    return { code: "SESSION_MAX_AGE", message: "Your session has reached its time limit. Sign in again.",
      audit: "Session passed the maximum length and was ended" };
  }
  if (!record.rotatedAt && Date.now() - record.createdAt.getTime() > config.session.idleMs) {
    return { code: "SESSION_IDLE", message: "You were signed out after a period of inactivity. Sign in again.",
      audit: "Session ended after the idle limit" };
  }
  return null;
}

async function refresh(req, res, next) {
  try {
    const rawToken = req.cookies?.refresh_token;
    if (!rawToken) {
      return res.status(401).json({
        success: false, message: "Refresh token not found", code: "NO_REFRESH_TOKEN",
      });
    }

    const incomingHash = hashToken(rawToken);
    const existingRecord = await prisma.refreshToken.findUnique({ where: { tokenHash: incomingHash } });

    if (existingRecord?.revoked) {
      // Explicitly revoked (logout, password change, or a prior confirmed-reuse
      // event) — always a hard stop, no grace window applies here.
      clearRefreshCookie(res);
      return res.status(401).json({
        success: false, message: "Invalid or expired refresh token", code: "INVALID_REFRESH_TOKEN",
      });
    }

    if (existingRecord?.rotatedAt) {
      const ageMs = Date.now() - existingRecord.rotatedAt.getTime();
      if (ageMs > REFRESH_REUSE_GRACE_MS) {
        // Reused well after it was rotated out — a real replay, not a race. Kill
        // every session on the account.
        await prisma.refreshToken.updateMany({
          where: { userId: existingRecord.userId },
          data: { revoked: true },
        });
        clearRefreshCookie(res);
        await writeAudit(existingRecord.userId, "auth.refresh.reuse", "security",
          "Refresh token reuse detected — all sessions revoked", req);
        return res.status(401).json({
          success: false, message: "Token reuse detected. Please log in again.", code: "TOKEN_REUSE",
        });
      }
      // Within the grace window — treat as a benign concurrent-request race
      // (e.g. two in-flight requests both triggered a refresh) and let it rotate
      // again rather than punishing the whole session.
    }

    if (!existingRecord || existingRecord.expiresAt < new Date()) {
      clearRefreshCookie(res);
      return res.status(401).json({
        success: false, message: "Invalid or expired refresh token", code: "INVALID_REFRESH_TOKEN",
      });
    }

    const ended = sessionEnd(existingRecord);
    if (ended) {
      await prisma.refreshToken.updateMany({
        where: { userId: existingRecord.userId, sessionCreatedAt: existingRecord.sessionCreatedAt },
        data: { revoked: true },
      });
      clearRefreshCookie(res);
      await writeAudit(existingRecord.userId, `auth.refresh.${ended.code === "SESSION_IDLE" ? "idle" : "max_age"}`, "security", ended.audit, req);
      return res.status(401).json({ success: false, message: ended.message, code: ended.code });
    }

    let payload;
    try { payload = verifyRefreshToken(rawToken); } catch {
      clearRefreshCookie(res);
      return res.status(401).json({
        success: false, message: "Invalid or expired refresh token", code: "INVALID_REFRESH_TOKEN",
      });
    }

    const user = await prisma.user.findUnique({ where: { id: existingRecord.userId } });
    if (!user) {
      clearRefreshCookie(res);
      return res.status(401).json({ success: false, message: "User not found", code: "USER_NOT_FOUND" });
    }
    if (user.status !== "Active") {
      clearRefreshCookie(res);
      return res.status(403).json({ success: false, message: "Account is no longer active" });
    }

    if (payload.sub !== user.id || (payload.version ?? 0) !== user.passwordVersion) {
      clearRefreshCookie(res);
      return res.status(401).json({ success: false, message: "Session has ended. Sign in again." });
    }

    // Rotate token — mark superseded (not hard-revoked) so the grace window above
    // can still recognize and tolerate a near-simultaneous duplicate request.
    await prisma.refreshToken.update({ where: { id: existingRecord.id }, data: { rotatedAt: new Date() } });
    const newAccessToken = generateAccessToken(buildTokenPayload(user));
    const newRawRefresh  = await issueRefreshToken(user, req, existingRecord.sessionCreatedAt);
    setRefreshCookie(res, newRawRefresh);

    res.json({ success: true, data: { accessToken: newAccessToken } });
  } catch (err) {
    next(err);
  }
}

async function getMe(req, res, next) {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    res.json({ success: true, data: { user: await buildUserResponse(user) } });
  } catch (err) {
    next(err);
  }
}

async function getInvite(req, res, next) {
  try {
    const { token } = req.params;
    const user = await prisma.user.findFirst({
      where: {
        inviteToken: hashToken(token),
        inviteTokenExpiry: { gt: new Date() },
        status: "Pending",
      },
      select: { id: true, name: true, email: true, activeRole: true },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invite link is invalid or has expired. Request a new one from your administrator.",
        code: "INVALID_INVITE",
      });
    }

    res.json({ success: true, data: user });
  } catch (err) {
    next(err);
  }
}

async function acceptInvite(req, res, next) {
  try {
    const { token, password } = req.body ?? {};

    if (typeof token !== "string" || typeof password !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
      return res.status(422).json({ success: false, message: "Token and password are required." });
    }
    const weakPassword = passwordProblem(password);
    if (weakPassword) return res.status(422).json({ success: false, message: weakPassword });

    const user = await prisma.user.findFirst({
      where: {
        inviteToken: hashToken(token),
        inviteTokenExpiry: { gt: new Date() },
        status: "Pending",
      },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invite link is invalid or has expired. Request a new one from your administrator.",
        code: "INVALID_INVITE",
      });
    }

    const hashed = await bcrypt.hash(password, config.bcryptRounds);
    const activated = await prisma.user.updateMany({
      where: { id: user.id, status: "Pending", inviteToken: hashToken(token), inviteTokenExpiry: { gt: new Date() } },
      data: {
        password: hashed,
        status: "Active",
        inviteToken: null,
        inviteTokenExpiry: null,
      },
    });

    if (!activated.count) {
      return res.status(409).json({ success: false, message: "This invitation has already been used or replaced." });
    }
    await writeAudit(user.id, "auth.account.activated", user.email, "Account activated via invite link", req);

    res.json({ success: true, message: "Account activated successfully. You can now log in." });
  } catch (err) {
    next(err);
  }
}

async function setPin(req, res, next) {
  try {
    const { pin, currentPassword } = req.body ?? {};
    if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) {
      return res.status(422).json({ success: false, message: "PIN must be 4-6 digits" });
    }
    if (typeof currentPassword !== "string" || !currentPassword) {
      return res.status(422).json({ success: false, message: "currentPassword is required to set a PIN" });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match) return res.status(400).json({ success: false, message: "Current password is incorrect" });

    const pinHash = await bcrypt.hash(pin, config.bcryptRounds);
    await prisma.user.update({ where: { id: user.id }, data: { pinHash } });
    await writeAudit(user.id, "auth.pin.set", "pin", "Quick-unlock PIN set/changed", req);

    res.json({ success: true, message: "PIN set" });
  } catch (err) { next(err); }
}

async function clearPin(req, res, next) {
  try {
    await prisma.user.update({ where: { id: req.user.sub }, data: { pinHash: null } });
    await writeAudit(req.user.sub, "auth.pin.cleared", "pin", "Quick-unlock PIN removed", req);
    res.json({ success: true, message: "PIN removed" });
  } catch (err) { next(err); }
}

async function verifyPin(req, res, next) {
  try {
    const { pin } = req.body ?? {};
    if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) return res.status(422).json({ success: false, message: "pin is required" });

    const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!user?.pinHash) {
      return res.status(409).json({ success: false, message: "No PIN set for this account", code: "NO_PIN_SET" });
    }

    const match = await bcrypt.compare(pin, user.pinHash);
    if (!match) {
      await writeAudit(user.id, "auth.pin.failed", "pin", "Incorrect quick-unlock PIN attempt", req);
      // 403, not 401 — the caller's access token is perfectly valid here (this
      // is a PIN-lock UI gate, not a re-authentication), so this must not go
      // through the frontend's generic "401 on an authenticated request means
      // the session is dead" handling in api.ts, which would otherwise force
      // a full logout on a simple lock-screen mistype.
      return res.status(403).json({ success: false, message: "Incorrect PIN", code: "INCORRECT_PIN" });
    }

    res.json({ success: true, message: "Unlocked" });
  } catch (err) { next(err); }
}

async function listSessions(req, res, next) {
  try {
    const currentRaw  = req.cookies?.refresh_token;
    const currentHash = currentRaw ? hashToken(currentRaw) : null;

    const sessions = await prisma.refreshToken.findMany({
      where: { userId: req.user.sub, revoked: false, rotatedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { id: true, ipAddress: true, userAgent: true, createdAt: true, expiresAt: true, tokenHash: true },
    });

    res.json({
      success: true,
      data: sessions.map(s => ({
        id: s.id,
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        current: s.tokenHash === currentHash,
      })),
    });
  } catch (err) { next(err); }
}

async function checkSession(req, res) {
  const rawToken = req.cookies?.refresh_token;
  if (!rawToken) return res.status(401).json({ success: false, message: "No active session" });

  const record = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
  if (!record || record.userId !== req.user.sub || record.revoked || record.expiresAt < new Date()) {
    return res.status(401).json({ success: false, message: "Session has been revoked", code: "SESSION_REVOKED" });
  }
  const ended = sessionEnd(record);
  if (ended) return res.status(401).json({ success: false, message: ended.message, code: ended.code });
  res.json({ success: true });
}

async function revokeSession(req, res, next) {
  try {
    const { id } = req.params;
    const session = await prisma.refreshToken.findUnique({ where: { id } });
    if (!session || session.revoked) {
      return res.status(404).json({ success: false, message: "Session not found" });
    }

    if (session.userId !== req.user.sub) {
      return res.status(404).json({ success: false, message: "Session not found" });
    }

    await prisma.refreshToken.update({ where: { id }, data: { revoked: true } });
    await writeAudit(req.user.sub, "auth.session.revoked", "session", "Revoked own session", req);
    res.json({ success: true, message: "Session revoked" });
  } catch (err) { next(err); }
}

module.exports = { login, logout, refresh, getMe, getInvite, acceptInvite, setPin, clearPin, verifyPin, listSessions, checkSession, revokeSession };
