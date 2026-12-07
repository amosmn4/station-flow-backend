"use strict";
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient({
  log: process.env.NODE_ENV === "development"
    ? ["warn", "error"]
    : ["error"],
  datasources: {
    db: {
      url: process.env.DATABASE_URL,
    },
  },
});

// Log slow queries (>1s) in all environments
prisma.$on("query", (e) => {
  if (e.duration > 1000) {
    console.warn(`[SLOW QUERY] ${e.duration}ms — ${e.query.slice(0, 120)}`);
  }
});

module.exports = prisma;
