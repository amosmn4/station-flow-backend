"use strict";
const { Router } = require("express");
const authRoutes = require("./auth");
const stationOperations = require("./stationOperations");

const router = Router();
router.use("/auth", authRoutes);
router.use("/operations", stationOperations);
router.get("/health", (_req, res) => {
  res.json({ success: true, status: "ok", timestamp: new Date().toISOString() });
});
module.exports = router;
