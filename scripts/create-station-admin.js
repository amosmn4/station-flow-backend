"use strict";
require("dotenv").config({ quiet: true });
const prisma = require("../src/config/prisma");
const { syncSystemAdmin } = require("./systemAdmin");

syncSystemAdmin(prisma).then(message => console.log(message)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
