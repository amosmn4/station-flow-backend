"use strict";
require("dotenv").config();

const config = {
  port: parseInt(process.env.PORT || "5000", 10),
  nodeEnv: process.env.NODE_ENV || "development",
  frontendUrl: process.env.FRONTEND_URL || "http://localhost:8080",

  jwt: {
    accessSecret:  process.env.JWT_ACCESS_SECRET,
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    accessExpiresIn:  process.env.JWT_ACCESS_EXPIRES_IN  || "15m",
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || "7d",
  },

  bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || "12", 10),

  session: {
    idleMs: parseInt(process.env.SESSION_IDLE_MINUTES || "180", 10) * 60000,
    maxMs: parseInt(process.env.SESSION_MAX_HOURS || "12", 10) * 3600000,
  },

  get isProd() { return this.nodeEnv === "production"; },
  get isDev()  { return this.nodeEnv !== "production"; },
};

const WEAK_SECRETS = [
  "isms_access_secret",
  "isms_refresh_secret",
  "change_in_production",
  "secret",
  "changeme",
  "password",
];

function validateConfig() {
  // Hard requirements — crash if missing
  const required = ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "DATABASE_URL"];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) {
    throw new Error(`Missing required env vars: ${missing.join(", ")}`);
  }

  if (!(config.session.idleMs > 0) || !(config.session.maxMs > 0)) {
    throw new Error("SESSION_IDLE_MINUTES and SESSION_MAX_HOURS must be positive whole numbers.");
  }

  if (config.isProd) {
    const secrets = [process.env.JWT_ACCESS_SECRET, process.env.JWT_REFRESH_SECRET];
    const weak = secrets.some(s => s.length < 32 || WEAK_SECRETS.some(w => s.toLowerCase().includes(w)));
    if (weak || secrets[0] === secrets[1]) {
      throw new Error("[SECURITY] JWT secrets must be two different random values of at least 32 characters. Generate each with: openssl rand -hex 32");
    }

    if (!process.env.CORS_ORIGINS) {
      console.warn("[SECURITY] CORS_ORIGINS not set — defaulting to FRONTEND_URL only");
    }

    if (config.bcryptRounds < 12) {
      console.warn(`[SECURITY] BCRYPT_ROUNDS=${config.bcryptRounds} is below recommended minimum of 12`);
    }
  }
}

module.exports = { config, validateConfig };
