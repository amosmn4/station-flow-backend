"use strict";
require("dotenv").config();
const bcrypt = require("bcryptjs");
const prisma = require("../src/config/prisma");
const { passwordProblem } = require("../src/utils/passwordPolicy");

async function main() {
  const email = process.env.STATION_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.STATION_ADMIN_PASSWORD;
  const name = process.env.STATION_ADMIN_NAME?.trim() || "Station Administrator";
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190 || name.length > 120) {
    throw new Error("Set a valid STATION_ADMIN_EMAIL and a STATION_ADMIN_NAME of at most 120 characters.");
  }
  const problem = passwordProblem(password, email);
  if (problem) throw new Error(`STATION_ADMIN_PASSWORD: ${problem}`);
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
