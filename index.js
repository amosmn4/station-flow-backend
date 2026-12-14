"use strict";
require("dotenv").config();
const { PrismaClient } = require("@prisma/client");
const { validateConfig } = require("./src/config/env");
const { config } = require("./src/config/env");
const app = require("./src/server");

const prisma = new PrismaClient();
let server;

async function main() {
  validateConfig();

  await prisma.$connect();
  console.log("[DB] Connected to database");

  server = app.listen(config.port, error => {
    if (error) {
      console.error(error.code === "EADDRINUSE"
        ? `[FATAL] Port ${config.port} is already in use. Stop the other API process or set PORT in .env.`
        : `[FATAL] Could not start the API: ${error.message}`);
      process.exit(1);
    }
    console.log(`[API] ISMS backend running on http://localhost:${config.port}`);
    console.log(`[API] Environment: ${config.nodeEnv}`);
  });
}

async function shutdown(signal) {
  console.log(`[API] ${signal} received — shutting down gracefully`);

  // Stop accepting new connections
  if (server) {
    server.close(() => console.log("[API] HTTP server closed"));
  }

  // Give in-flight requests up to 10s to finish
  setTimeout(() => {
    console.error("[API] Forced shutdown after timeout");
    process.exit(1);
  }, 10_000).unref();

  try {
    await prisma.$disconnect();
    console.log("[DB] Disconnected from database");
    process.exit(0);
  } catch (err) {
    console.error("[DB] Error during disconnect:", err.message);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));

process.on("uncaughtException", (err) => {
  console.error("[FATAL] Uncaught exception:", err);
  shutdown("uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] Unhandled rejection:", reason);
  shutdown("unhandledRejection");
});

main().catch(err => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
