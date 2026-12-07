"use strict";
require("dotenv").config();
const express      = require("express");
const cors         = require("cors");
const helmet       = require("helmet");
const compression  = require("compression");
const cookieParser = require("cookie-parser");
const morgan       = require("morgan");
const rateLimit    = require("express-rate-limit");
const { config }   = require("./config/env");
const routes       = require("./routes");
const { errorHandler, notFound } = require("./middleware/errorHandler");

const app = express();


// ── Security headers ──────────────────────────────────────────────────────────
app.use(helmet({
  crossOriginEmbedderPolicy: false,          // allow embedding in iframes (careers page)
  contentSecurityPolicy: config.isProd ? undefined : false, // enable CSP in prod only
}));

// ── Response compression (gzip) ───────────────────────────────────────────────
app.use(compression({ threshold: 1024 })); // compress responses > 1kb

// ── CORS ──────────────────────────────────────────────────────────────────────
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
  : [config.frontendUrl];

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (config.isDev && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// ── Body parsing — 3mb limit (base64 branding logos/photos need headroom above
// raw JSON payloads; still far below the 8mb public CV-upload limit below) ────
app.use(express.json({ limit: "3mb" }));
app.use(express.urlencoded({ extended: false, limit: "3mb" }));
app.use(cookieParser());

// ── Global rate limiter — catch-all safety net (200 req/min per IP) ──────────
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many requests, please slow down." },
  skip: (req) => req.path === "/api/v1/health", // health check is exempt
});
app.use("/api/v1", globalLimiter);

// ── Logging ───────────────────────────────────────────────────────────────────
if (config.isDev) {
  app.use(morgan("dev"));
}

// ── Routes ────────────────────────────────────────────────────────────────────
app.use("/api/v1", routes);

// ── Error handling ────────────────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

module.exports = app;
