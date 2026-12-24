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

let server, base, token, station;
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(new Date());
const month = { from: `${day.slice(0, 7)}-01`, to: day };

async function api(method, path, body) {
  const response = await fetch(`${base}/api/v1/operations/stations/${station.id}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  return { status: response.status, data: json.data, message: json.message };
}
const ok = async (method, path, body) => {
  const result = await api(method, path, body);
  assert.ok(result.status < 300, `${method} ${path} failed: ${result.status} ${result.message}`);
  return result.data;
};
const refused = async (method, path, body, pattern) => {
  const result = await api(method, path, body);
  assert.ok(result.status >= 400, `${method} ${path} should have failed`);
  if (pattern) assert.match(result.message, pattern);
  return result;
};

test.before(async () => {
  const tables = await prisma.$queryRaw`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
  for (const { name } of tables) await prisma.$executeRawUnsafe(`TRUNCATE TABLE \`${name}\``);
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
  const business = await prisma.business.create({ data: { name: "Import Test Business" } });
  station = await prisma.station.create({ data: { name: "Import Test Station", businessId: business.id } });
  const admin = await prisma.user.create({ data: { name: "Test Admin", email: "import-admin@test.local", activeRole: "Admin", businessId: business.id } });
  token = generateAccessToken({ sub: admin.id, version: 0 });
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  await prisma.$disconnect();
});

const ids = {};
const year = day.slice(0, 4);
const jan = n => `${year}-01-${String(n).padStart(2, "0")}`;

test("import setup: tanks, a supplier and nothing live yet", async () => {
  ids.petrol = (await ok("POST", "/fuel/tanks", { name: "Tank 1", fuelType: "Petrol", capacity: "20000", stock: "5000" })).id;
  await ok("POST", "/fuel/tanks", { name: "Tank 2", fuelType: "Diesel", capacity: "20000", stock: "8000" });
  await ok("POST", "/fuel/suppliers", { name: "Savanna Energy", kraPin: "P051234567X", fuels: ["Petrol", "Diesel"] });
});

test("daily sales are checked row by row, imported, reported and undone", async () => {
  const rows = [
    { sheet: "January", line: 2, day: jan(1), fuelType: "PMS", litres: "1,000.50", amount: "180,090.00", cash: "100000", mpesa: "80090" },
    { sheet: "January", line: 2, day: jan(1), fuelType: "AGO", litres: "500", price: "170" },
    { sheet: "January", line: 3, day: jan(1), fuelType: "Super", litres: "10", amount: "1800" },
    { sheet: "January", line: 4, day: "2026-02-30", fuelType: "Diesel", litres: "1", amount: "1" },
    { sheet: "January", line: 5, day: jan(2), fuelType: "Jet A1", litres: "1", amount: "1" },
  ];
  const check = await ok("POST", "/fuel/import/check", { kind: "sales", rows });
  assert.equal(check.ok, 2);
  assert.deepEqual(check.problems.map(row => row.line), [3, 4, 5]);
  assert.match(check.problems[0].message, /twice/);
  await refused("POST", "/fuel/import", { kind: "sales", fileName: "2026.xlsx", rows }, /problems/);
  const batch = await ok("POST", "/fuel/import", { kind: "sales", fileName: "2026.xlsx", rows: rows.slice(0, 2) });
  assert.equal(batch.rows, 2);
  const again = await ok("POST", "/fuel/import/check", { kind: "sales", rows: rows.slice(0, 1) });
  assert.match(again.problems[0].message, /already imported/);
  const { shifts } = await ok("GET", `/fuel/shifts?from=${jan(1)}&to=${jan(31)}`);
  assert.equal(shifts.length, 1);
  assert.equal(shifts[0].imported, true);
  assert.equal(shifts[0].litres, 1500_50);
  assert.equal(shifts[0].amount, 180090_00 + 85000_00);
  assert.equal(shifts[0].cash, 100000_00);
  const report = await ok("GET", `/fuel/reports?from=${jan(1)}&to=${jan(31)}`);
  assert.equal(report.months[11].amount, 265090_00);
  const { batches } = await ok("GET", "/fuel/imports");
  assert.equal(batches[0].by, "Test Admin");
  await ok("POST", `/fuel/imports/${batch.id}/undo`);
  assert.equal((await ok("GET", `/fuel/shifts?from=${jan(1)}&to=${jan(31)}`)).shifts.length, 0);
  await refused("POST", `/fuel/imports/${batch.id}/undo`, undefined, /already undone/);
});

test("clients with opening balances, fleet sales and payments import in order", async () => {
  const clients = await ok("POST", "/fuel/import", { kind: "clients", fileName: "clients.xlsx", openingDay: jan(1),
    rows: [{ name: "Haulage Ltd", kraPin: "p051234567x", opening: "50000", creditLimit: "200000" }, { name: "Matatu Sacco" }] });
  await refused("POST", "/fuel/import", { kind: "clients", rows: [{ name: "haulage ltd" }] }, /problems/);
  await ok("POST", "/fuel/import", { kind: "fleet", fileName: "fleet.xlsx", rows: [{ day: jan(5), client: "Haulage Ltd", fuelType: "Diesel", litres: "100", amount: "17000", vehicle: "kda 412m" }] });
  const over = await ok("POST", "/fuel/import/check", { kind: "payments", rows: [{ day: jan(10), client: "Matatu Sacco", amount: "10" }] });
  assert.match(over.problems[0].message, /owes/);
  await ok("POST", "/fuel/import", { kind: "payments", fileName: "pay.xlsx", rows: [{ day: jan(10), client: "FC-0001", amount: "60000", method: "mpesa", reference: "qx12" }] });
  const { clients: list } = await ok("GET", `/fuel/clients?from=${jan(1)}&to=${day}`);
  const haulage = list.find(row => row.name === "Haulage Ltd");
  assert.equal(haulage.balance, 7000_00);
  await refused("POST", `/fuel/imports/${clients.id}/undo`, undefined, /Payments have been recorded/);
});

test("pump readings become daily sales per fuel from the meter differences", async () => {
  const reading = (d, nozzle, fuelType, e, c, m) => ({ sheet: "January", line: 1, day: jan(d), nozzle, fuelType,
    electronicOpening: e[0], electronicClosing: e[1], cashOpening: c[0], cashClosing: c[1], manualOpening: m?.[0], manualClosing: m?.[1] });
  const rows = [
    reading(6, "P1-N1A", "Super Petrol", ["1,000.00", "1,100.00"], ["180000", "198000"], ["1000", "1100"]),
    reading(6, "P1-N1B", "Super Petrol", ["500", "550"], ["90000", "99000"]),
    reading(6, "P1-N2A", "Diesel", ["2000", "2200"], ["340000", "374000"]),
    reading(6, "P1-N2A", "Diesel", ["2200", "2300"], ["374000", "391000"]),
    reading(7, "P1-N2B", "Diesel", ["300", "250"], ["1", "2"]),
  ];
  const check = await ok("POST", "/fuel/import/check", { kind: "readings", rows });
  assert.equal(check.ok, 3);
  assert.match(check.problems[0].message, /twice/);
  assert.match(check.problems[1].message, /below the opening/);
  await ok("POST", "/fuel/import", { kind: "readings", fileName: "readings.xlsx", rows: rows.slice(0, 3) });
  const { shifts } = await ok("GET", `/fuel/shifts?from=${jan(6)}&to=${jan(6)}`);
  assert.equal(shifts.length, 1);
  assert.equal(shifts[0].litres, 350_00);
  assert.equal(shifts[0].amount, 27000_00 + 34000_00);
  assert.equal(shifts[0].fuel.Petrol.litres, 150_00);
  const again = await ok("POST", "/fuel/import/check", { kind: "readings", rows: rows.slice(2, 3) });
  assert.match(again.problems[0].message, /already imported/);
});

test("deliveries import without touching tank stock, and live shifts set the cutoff", async () => {
  await ok("POST", "/fuel/import", { kind: "deliveries", fileName: "supply.xlsx", rows: [{ day: jan(3), reference: "dn-1", supplier: "savanna energy", fuelType: "Petrol", litres: "10000", costPerLitre: "160", paid: "no" }] });
  const setup = await ok("GET", "/fuel/setup");
  assert.equal(Number(setup.tanks.find(row => row.id === ids.petrol).stock), 5000);
  const balance = await ok("GET", `/fuel/balance?to=${jan(31)}`);
  assert.equal(balance.supplierPayable, 1600000_00);
  await prisma.stationShift.create({ data: { stationId: station.id, number: 1, day: jan(20), label: "Day", startsAt: new Date(), endsAt: new Date(),
    openedBy: (await prisma.user.findFirst()).id, prices: {}, crew: [] } });
  const late = await ok("POST", "/fuel/import/check", { kind: "sales", rows: [{ day: jan(25), fuelType: "Petrol", litres: "1", amount: "1" }] });
  assert.match(late.problems[0].message, /first live shift/);
});
