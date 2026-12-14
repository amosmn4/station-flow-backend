"use strict";
const { Router } = require("express");
const { rateLimit } = require("express-rate-limit");
const { authenticate } = require("../middleware/auth");
const auth = require("../controllers/authController");

const router = Router();
const loginLimit = rateLimit({ windowMs: 15 * 60000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false,
  message: { success: false, message: "Too many sign-in attempts. Try again in 15 minutes." } });
const accountLimit = rateLimit({ windowMs: 15 * 60000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false,
  keyGenerator: req => `account:${String(req.body?.email ?? "").trim().toLowerCase().slice(0, 190)}`,
  message: { success: false, message: "Too many sign-in attempts for this account. Try again in 15 minutes." } });
const pinLimit = rateLimit({ windowMs: 15 * 60000, limit: 20, keyGenerator: req => req.user.sub,
  message: { success: false, message: "Too many PIN attempts. Try again in 15 minutes." } });

router.post("/login", loginLimit, accountLimit, auth.login);
router.post("/refresh", auth.refresh);
router.get("/invite/:token", auth.getInvite);
router.post("/invite/accept", auth.acceptInvite);
router.post("/logout", auth.logout);
router.get("/me", authenticate, auth.getMe);
router.put("/pin", authenticate, pinLimit, auth.setPin);
router.delete("/pin", authenticate, auth.clearPin);
router.post("/pin/verify", authenticate, pinLimit, auth.verifyPin);
router.get("/sessions", authenticate, auth.listSessions);
router.delete("/sessions/:id", authenticate, auth.revokeSession);
router.get("/session/check", authenticate, auth.checkSession);

module.exports = router;
