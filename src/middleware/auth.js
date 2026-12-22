"use strict";
const { verifyAccessToken } = require("../utils/jwt");

const prisma = require("../config/prisma");

async function authenticate(req, res, next) {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  const token = authHeader.slice(7);
  try {
    const decoded = verifyAccessToken(token);
    if (typeof decoded.sub !== "string" || decoded.purpose) {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }
    req.user = decoded;
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ success: false, message: "Token expired", code: "TOKEN_EXPIRED" });
    }
    return res.status(401).json({ success: false, message: "Invalid token" });
  }
  const user = await prisma.user.findUnique({
    where: { id: req.user.sub }, select: { id: true, status: true, passwordVersion: true, activeRole: true, homeLocation: true, roleId: true, allStations: true, businessId: true },
  });
  if (user?.status !== "Active" || user.passwordVersion !== (req.user.version ?? 0)) {
    return res.status(401).json({ success: false, message: "Session has ended. Sign in again." });
  }
  req.account = user;
  next();
}

module.exports = { authenticate };
