"use strict";
const { config } = require("../config/env");

function errorHandler(err, req, res, next) {
  // Never expose stack traces or internal details in production
  const isDev = config.isDev;

  // Log everything server-side with request context
  console.error(`[ERROR] ${req.method} ${req.path} — ${err.message}`, {
    requestId: req.id,
    ip: req.ip,
    userAgent: req.headers["user-agent"],
    userId: req.user?.sub,
    ...(isDev && { stack: err.stack }),
  });

  // Prisma constraint errors
  if (err.name === "PrismaClientKnownRequestError") {
    if (err.code === "P2002") {
      return res.status(409).json({ success: false, message: "A record with that value already exists" });
    }
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Record not found" });
    }
    return res.status(400).json({ success: false, message: "Database request error" });
  }

  if (err.name === "PrismaClientValidationError") {
    return res.status(400).json({ success: false, message: "Invalid data provided" });
  }

  // JWT errors from auth middleware
  if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }

  // CORS errors
  if (err.message && err.message.startsWith("CORS:")) {
    return res.status(403).json({ success: false, message: "Request origin not allowed" });
  }

  // Payload too large
  if (err.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Request payload too large" });
  }

  const status  = err.status || err.statusCode || 500;
  // For 5xx errors, never leak internal details to clients
  const message = status >= 500 ? "Internal server error" : (err.message || "An error occurred");

  res.status(status).json({ success: false, message });
}

function notFound(req, res) {
  res.status(404).json({ success: false, message: `Route ${req.method} ${req.path} not found` });
}

module.exports = { errorHandler, notFound };
