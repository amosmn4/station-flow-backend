"use strict";
require("dotenv").config();
const bcrypt = require("bcryptjs");
const prisma = require("../src/config/prisma");

async function main() {
  const email = process.env.STATION_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.STATION_ADMIN_PASSWORD;
  const name = process.env.STATION_ADMIN_NAME?.trim() || "Station Administrator";
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190 ||
      name.length > 120 || !password || password.length < 12 || Buffer.byteLength(password) > 72) {
    throw new Error("Set a valid STATION_ADMIN_EMAIL and a STATION_ADMIN_PASSWORD of at least 12 characters and at most 72 bytes.");
  }
  const hash = await bcrypt.hash(password, 12);
  await prisma.$transaction(async tx => {
    const existing = await tx.user.findUnique({ where: { email } });
    if (existing) throw new Error("This email is already registered. Sign in with the existing account.");
    await tx.user.create({ data: { name, email, password: hash, activeRole: "Admin" } });
  });
  console.log("Station administrator created.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
