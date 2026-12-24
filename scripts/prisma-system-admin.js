#!/usr/bin/env node
"use strict";
const path = require("node:path");
const readline = require("node:readline");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });

const reply = message => process.stderr.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

async function generate() {
  if (process.env.SKIP_SYSTEM_ADMIN_SYNC === "1" || !process.env.DATABASE_URL) return;
  let prisma;
  try {
    const { PrismaClient } = require("@prisma/client");
    prisma = new PrismaClient();
    const { syncSystemAdmin } = require("./systemAdmin");
    console.log(`System admin: ${await syncSystemAdmin(prisma)}`);
  } catch (error) {
    console.log(`System admin not synced: ${error.message.split("\n").filter(Boolean).pop()}`);
  } finally {
    await prisma?.$disconnect().catch(() => {});
  }
}

readline.createInterface({ input: process.stdin }).on("line", async line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "getManifest") reply({ id: request.id, result: { manifest: { prettyName: "System admin from .env", defaultOutput: "../node_modules/.system-admin", requiresGenerators: ["prisma-client-js"] } } });
  if (request.method === "generate") { await generate(); reply({ id: request.id, result: null }); }
});
