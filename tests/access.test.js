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
const { requirement } = require("../src/services/accessControl");

let server, base, owner, north, south;
const tokens = {};
const roles = {};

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
const denied = async (...args) => {
  const result = await call(...args);
  assert.equal(result.status, 403, `${args[1]} ${args[2]} should be refused, got ${result.status} ${result.message}`);
  return result;
};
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
  const business = await prisma.business.create({ data: { name: "Access Test Business" } });
  north = await prisma.station.create({ data: { name: "North", businessId: business.id } });
  south = await prisma.station.create({ data: { name: "South", businessId: business.id } });
  owner = await prisma.user.create({ data: { name: "Owner", email: "owner@test.local", activeRole: "Admin", businessId: business.id } });
  tokens.owner = generateAccessToken({ sub: owner.id, version: 0 });
  await prisma.user.create({ data: { name: "Old Manager", email: "old@test.local", activeRole: "Manager", homeLocation: north.id, businessId: business.id } });
  tokens.old = await signIn("old@test.local");
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  await prisma.$disconnect();
});

test("route map sends each request to the right module", () => {
  assert.deepEqual(requirement("GET", "/fuel/clients"), { area: "finance", level: "view" });
  assert.deepEqual(requirement("POST", "/fuel/shifts/abc/close"), { area: "shifts", level: "edit" });
  assert.deepEqual(requirement("POST", "/maintain/staff/x/remove"), { area: "staff", level: "manage" });
  assert.deepEqual(requirement("POST", "/maintain/pump/x/edit"), { area: "setup", level: "edit" });
  assert.equal(requirement("GET", "/fuel/setup"), null);
  assert.deepEqual(requirement("POST", "/work-records/lpg"), { area: "owner", level: "manage" });
});

test("owner sets up the business, roles and users", async () => {
  const me = await ok("owner", "GET", "/access");
  assert.equal(me.owner, true);
  await ok("owner", "POST", "/business", { name: "Savanna Fuels Ltd", kraPin: "p051234567x" });
  const team = await ok("owner", "GET", "/team");
  assert.deepEqual(team.roles.map(role => role.name), ["Station manager", "Supervisor", "Finance"]);
  for (const role of team.roles) roles[role.key] = role.id;
  assert.equal(team.users.find(user => user.email === "old@test.local").roleId, roles.manager);
  const custom = await ok("owner", "POST", "/team/roles", { name: "Auditor", permissions: { reports: "view", finance: "view", shifts: "bogus" } });
  assert.equal(custom.permissions.shifts, "none");
  await ok("owner", "POST", "/team/users", { name: "Sam Supervisor", email: "sam@test.local", roleId: roles.supervisor, stationId: north.id, password: "Forecourt2026x" });
  await ok("owner", "POST", "/team/users", { name: "Fiona Finance", email: "fiona@test.local", roleId: roles.finance, stationId: "all", password: "Accounts2026x" });
  await denied("old", "POST", "/team/roles", { name: "Sneaky", permissions: {} });
  tokens.sam = await signIn("sam@test.local");
  tokens.fiona = await signIn("fiona@test.local");
});

test("a branch manager manages people at their own station only", async () => {
  const team = await ok("old", "GET", "/team");
  assert.equal(team.owner, false);
  assert.deepEqual(team.users.map(user => user.email), ["sam@test.local"]);
  assert.deepEqual(team.stations.map(station => station.name), ["North"]);
  assert.equal(team.roles.find(role => role.id === roles.supervisor).assignable, true);
  assert.equal(team.roles.find(role => role.id === roles.finance).assignable, false);
  const nia = { name: "Nia Night", email: "nia@test.local", roleId: roles.supervisor, stationId: north.id, password: "Nightshift2026x" };
  await ok("old", "POST", "/team/users", nia);
  await denied("old", "POST", "/team/users", { ...nia, email: "nia2@test.local", stationId: south.id });
  await denied("old", "POST", "/team/users", { ...nia, email: "nia3@test.local", stationId: "all" });
  await denied("old", "POST", "/team/users", { ...nia, email: "nia4@test.local", roleId: roles.finance });
  const added = await prisma.user.findUnique({ where: { email: "nia@test.local" } });
  await ok("old", "POST", `/team/users/${added.id}/password`, { password: "Nightshift2026y" });
  const fiona = await prisma.user.findUnique({ where: { email: "fiona@test.local" } });
  await denied("old", "POST", `/team/users/${fiona.id}`, { name: "Fiona", roleId: roles.supervisor, stationId: north.id });
  const self = await prisma.user.findUnique({ where: { email: "old@test.local" } });
  await denied("old", "POST", `/team/users/${self.id}`, { name: "Me", roleId: roles.manager, stationId: north.id });
  await denied("old", "POST", "/business", { name: "Taken over" });
  await denied("sam", "GET", "/team");
});

test("each role only reaches its modules", async () => {
  const at = station => `/stations/${station.id}`;
  await ok("sam", "GET", `${at(north)}/fuel/setup`);
  await ok("sam", "GET", `${at(north)}/fuel/shifts`);
  await denied("sam", "GET", `${at(north)}/fuel/clients`);
  await denied("sam", "POST", `${at(north)}/fuel/tanks`, { name: "T", fuelType: "Petrol", capacity: "100" });
  await denied("sam", "POST", `${at(north)}/fuel/staff`, { name: "X" });
  assert.equal((await call("sam", "GET", `${at(south)}/fuel/setup`)).status, 404);

  await ok("fiona", "GET", `${at(north)}/fuel/clients`);
  await ok("fiona", "GET", `${at(south)}/fuel/clients`);
  await ok("fiona", "POST", `${at(south)}/fuel/clients`, { name: "Haulage Ltd", vehicles: "KDA 412M" });
  await denied("fiona", "POST", `${at(north)}/fuel/shifts`, { day: "2026-12-01" });
  await denied("fiona", "POST", `${at(north)}/fuel/tanks`, { name: "T", fuelType: "Petrol", capacity: "100" });
  const stations = await ok("fiona", "GET", "/stations");
  assert.equal(stations.stations.length, 2);

  await ok("old", "POST", `${at(north)}/fuel/tanks`, { name: "Tank 1", fuelType: "Petrol", capacity: "1000" });
  await denied("old", "GET", `${at(north)}/work-records`);
});

test("owner changes a role and deactivates a user", async () => {
  await ok("owner", "POST", `/team/roles/${roles.supervisor}`, { name: "Supervisor", permissions: { shifts: "edit", setup: "view", finance: "view", staff: "view", reports: "view", users: "none" } });
  await ok("sam", "GET", `/stations/${north.id}/fuel/clients`);
  await denied("sam", "POST", `/stations/${north.id}/fuel/clients`, { name: "Other" });
  const sam = await prisma.user.findUnique({ where: { email: "sam@test.local" } });
  await ok("owner", "POST", `/team/users/${sam.id}`, { name: sam.name, roleId: roles.supervisor, stationId: north.id, status: "Inactive" });
  assert.equal((await call("sam", "GET", "/access")).status, 401);
  const refused = await call("owner", "POST", `/team/roles/${roles.finance}`, { remove: true });
  assert.equal(refused.status, 409);
});
