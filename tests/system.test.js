"use strict";
require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");

const url = new URL(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
if (!process.env.TEST_DATABASE_URL) url.pathname = "/station_flow_test";
if (!url.pathname.endsWith("_test")) throw new Error("Tests only run against a database whose name ends in _test.");
process.env.DATABASE_URL = url.toString();
process.env.NODE_ENV = "test";

const prisma = require("../src/config/prisma");
const app = require("../src/server");
const { generateAccessToken } = require("../src/utils/jwt");

let server, base;
const tokens = {};
const ids = {};

async function call(who, method, path, body) {
  const response = await fetch(`${base}/api/v1/operations${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens[who]}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  return { status: response.status, data: json.data, message: json.message };
}
const ok = async (...args) => {
  const result = await call(...args);
  assert.ok(result.status < 300, `${args[1]} ${args[2]} failed: ${result.status} ${result.message}`);
  return result.data;
};
const status = async (...args) => (await call(...args)).status;
const signIn = async email => {
  const user = await prisma.user.findUnique({ where: { email } });
  return generateAccessToken({ sub: user.id, version: user.passwordVersion });
};

test.before(async () => {
  const tables = await prisma.$queryRaw`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
  for (const { name } of tables) await prisma.$executeRawUnsafe(`TRUNCATE TABLE \`${name}\``);
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
  const system = await prisma.user.create({ data: { name: "Developer", email: "dev@test.local", activeRole: "SystemAdmin" } });
  tokens.system = generateAccessToken({ sub: system.id, version: 0 });
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  await prisma.$disconnect();
});

test("system admin creates businesses and their owners", async () => {
  const access = await ok("system", "GET", "/access");
  assert.equal(access.system, true);
  assert.equal(await status("system", "GET", "/stations"), 403);
  const first = await ok("system", "POST", "/system/businesses", { name: "Savanna Fuels", kraPin: "P051234567X",
    ownerName: "Grace Owner", ownerEmail: "grace@test.local", ownerPassword: "Savanna2026x" });
  const second = await ok("system", "POST", "/system/businesses", { name: "Rift Energy",
    ownerName: "Tom Owner", ownerEmail: "tom@test.local", ownerPassword: "RiftValley2026x" });
  ids.first = first.business.id;
  ids.second = second.business.id;
  assert.equal((await call("system", "POST", "/system/businesses", { name: "Copy", ownerName: "X", ownerEmail: "grace@test.local", ownerPassword: "Savanna2026x" })).status, 409);
  const list = await ok("system", "GET", "/system/businesses");
  assert.deepEqual(list.map(row => row.name).sort(), ["Rift Energy", "Savanna Fuels"]);
  tokens.grace = await signIn("grace@test.local");
  tokens.tom = await signIn("tom@test.local");
  assert.equal(await status("grace", "GET", "/system/businesses"), 403);
});

test("each business only sees its own stations, people and roles", async () => {
  const north = await ok("grace", "POST", "/stations", { name: "Savanna North" });
  await ok("tom", "POST", "/stations", { name: "Rift Main" });
  const mine = await ok("grace", "GET", "/stations");
  assert.deepEqual(mine.stations.map(row => row.name), ["Savanna North"]);
  assert.equal(await status("tom", "GET", `/stations/${north.id}/fuel/setup`), 404);
  const team = await ok("grace", "GET", "/team");
  assert.equal(team.roles.length, 3);
  assert.deepEqual(team.users.map(row => row.email), ["grace@test.local"]);
  const tomTeam = await ok("tom", "GET", "/team");
  const tomRole = tomTeam.roles[0].id;
  assert.equal((await call("grace", "POST", "/team/users", { name: "Spy", email: "spy@test.local", roleId: tomRole, stationId: north.id, password: "Spying2026xx" })).status, 404);
  const me = await ok("grace", "GET", "/access");
  assert.equal(me.business.name, "Savanna Fuels");
});

test("suspending a business locks its people out; owners can be added and reset", async () => {
  await ok("system", "POST", `/system/businesses/${ids.second}`, { name: "Rift Energy", status: "Suspended" });
  assert.equal(await status("tom", "GET", "/stations"), 403);
  await ok("system", "POST", `/system/businesses/${ids.second}`, { name: "Rift Energy", status: "Active" });
  assert.equal(await status("tom", "GET", "/stations"), 200);
  const added = await ok("system", "POST", `/system/businesses/${ids.first}/owners`, { ownerName: "Ken Partner", ownerEmail: "ken@test.local", ownerPassword: "Partner2026xx" });
  const grace = await prisma.user.findUnique({ where: { email: "grace@test.local" } });
  await ok("system", "POST", `/system/owners/${grace.id}/password`, { password: "NewSavanna2026x" });
  assert.equal(await status("grace", "GET", "/stations"), 401);
  await ok("system", "POST", `/system/owners/${added.user.id}`, { name: "Ken Partner", status: "Inactive" });
  const tom = await prisma.user.findUnique({ where: { email: "tom@test.local" } });
  assert.equal((await call("system", "POST", `/system/owners/${tom.id}`, { name: "Tom Owner", status: "Inactive" })).status, 409);
});
