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
const quantity = async id => (await prisma.stationStock.findUnique({ where: { id } })).quantity;

test.before(async () => {
  const tables = await prisma.$queryRaw`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
  for (const { name } of tables) await prisma.$executeRawUnsafe(`TRUNCATE TABLE \`${name}\``);
  await prisma.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
  station = await prisma.station.create({ data: { name: "Test Station" } });
  const admin = await prisma.user.create({ data: { name: "Test Admin", email: "admin@test.local", activeRole: "Admin" } });
  token = generateAccessToken({ sub: admin.id, version: 0 });
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  await prisma.$disconnect();
});

const items = {};
const staff = {};

test("set up stock items and staff per module", async () => {
  items.oil = await ok("POST", "/stock", { module: "Inventory", name: "Engine oil 1L", unit: "Bottles" });
  items.full = await ok("POST", "/stock", { module: "LPG", name: "Full 13 kg", unit: "Cylinders" });
  items.empty = await ok("POST", "/stock", { module: "LPG", name: "Empty 13 kg", unit: "Cylinders" });
  staff.store = await ok("POST", "/staff", { name: "Store Keeper", module: "Inventory" });
  staff.lpg = await ok("POST", "/staff", { name: "Gas Attendant", module: "LPG" });
  staff.garage = await ok("POST", "/staff", { name: "Mechanic", module: "Auto Services" });
  staff.water = await ok("POST", "/staff", { name: "Water Operator", module: "Water" });
  assert.equal(staff.lpg.module, "LPG");
  assert.equal(await quantity(items.oil.id), 0);
});

test("goods receipt with a new supplier posts in one step with an automatic reference", async () => {
  const receipt = await ok("POST", "/work-records/receipts", { post: "true", supplierId: "new", newSupplierName: "Oil Distributors Ltd",
    stockId: items.oil.id, quantity: "10", unitCost: "450", staffId: staff.store.id, date: day });
  assert.equal(receipt.status, "Posted");
  assert.match(receipt.reference, /^GRN-\d{8}-001$/);
  assert.equal(await quantity(items.oil.id), 10);
  const supplier = await prisma.stationWorkRecord.findFirst({ where: { stationId: station.id, kind: "suppliers" } });
  assert.equal(supplier.details.name, "Oil Distributors Ltd");
  assert.equal(receipt.details.supplierId, supplier.id);
  const duplicate = await api("POST", "/work-records/receipts", { supplierId: "new", newSupplierName: "Oil Distributors Ltd",
    stockId: items.oil.id, quantity: "1", unitCost: "1", staffId: staff.store.id, date: day });
  assert.equal(duplicate.status, 409);
});

test("manual removal, sales and voids keep stock and movements in step", async () => {
  await ok("POST", "/transactions", { module: "Inventory", kind: "stock_out", stockId: items.oil.id, quantity: "2" });
  assert.equal(await quantity(items.oil.id), 8);
  const short = await api("POST", "/transactions", { module: "Inventory", kind: "sale", stockId: items.oil.id, quantity: "9", cash: "100", mpesa: "0" });
  assert.equal(short.status, 409);
  assert.equal(await quantity(items.oil.id), 8);
  const sale = await ok("POST", "/transactions", { module: "Inventory", kind: "sale", stockId: items.oil.id, quantity: "3",
    cash: "1500", mpesa: "0", employeeId: staff.store.id });
  assert.equal(await quantity(items.oil.id), 5);
  await ok("POST", `/maintain/transaction/${sale.id}/void`, { reason: "Entered twice" });
  assert.equal(await quantity(items.oil.id), 8);
});

test("staff from another module are refused", async () => {
  const result = await api("POST", "/transactions", { module: "Inventory", kind: "sale", stockId: items.oil.id, quantity: "1",
    cash: "500", mpesa: "0", employeeId: staff.water.id });
  assert.equal(result.status, 409);
  assert.equal(await quantity(items.oil.id), 8);
});

test("stock count changes stock only after approval", async () => {
  const count = await ok("POST", "/work-records/counts", { stockId: items.oil.id, counted: "6", staffId: staff.store.id, date: day });
  assert.equal(count.details.variance, -2);
  assert.equal(await quantity(items.oil.id), 8);
  await ok("POST", `/work-records/counts/${count.id}/advance`, {});
  assert.equal(await quantity(items.oil.id), 6);
});

test("LPG exchange moves full and empty stock and records the payment as an LPG sale", async () => {
  await ok("POST", "/transactions", { module: "LPG", kind: "stock_in", stockId: items.full.id, quantity: "5" });
  const noPayment = await api("POST", "/work-records/exchanges", { post: "true", fullStockId: items.full.id,
    emptyStockId: items.empty.id, quantity: "1", date: day });
  assert.equal(noPayment.status, 422);
  assert.equal(await quantity(items.full.id), 5);
  assert.equal(await prisma.stationWorkRecord.count({ where: { kind: "exchanges" } }), 0);
  const exchange = await ok("POST", "/work-records/exchanges", { post: "true", fullStockId: items.full.id,
    emptyStockId: items.empty.id, quantity: "2", cash: "3000", mpesa: "200", staffId: staff.lpg.id, date: day });
  assert.equal(exchange.status, "Posted");
  assert.match(exchange.reference, /^EX-\d{8}-001$/);
  assert.equal(await quantity(items.full.id), 3);
  assert.equal(await quantity(items.empty.id), 2);
  const sale = await prisma.stationTransaction.findFirst({ where: { workRecordId: exchange.id, kind: "sale" } });
  assert.equal(sale.module, "LPG");
  assert.equal(sale.cash, 300000);
  assert.equal(sale.mpesa, 20000);
  assert.equal(sale.staffName, "Gas Attendant");
});

test("a garage job using general inventory parts shows in both modules' movements", async () => {
  const job = await ok("POST", "/work-records/jobs", { vehicle: "KDA 123A", customer: "Walk-in", staffId: staff.garage.id,
    service: "Oil change", progress: "In progress", estimatedLabour: "1000", estimatedParts: "450",
    actualLabour: "1000", actualParts: "450", stockId: items.oil.id, quantity: "1", date: day });
  assert.equal(job.status, "Open");
  await ok("POST", `/work-records/jobs/${job.id}/advance`, {});
  assert.equal(await quantity(items.oil.id), 5);
  const movement = await prisma.stationTransaction.findFirst({ where: { workRecordId: job.id } });
  assert.equal(movement.module, "Auto Services");
  for (const module of ["Auto Services", "Inventory"]) {
    const list = await ok("GET", `/transactions?module=${encodeURIComponent(module)}&kind=movements&page=1&size=50`);
    assert.ok(list.rows.some(row => row.id === movement.id), `missing from ${module} movements`);
  }
});

test("all movements reconcile with on-hand stock for every item", async () => {
  const stock = await prisma.stationStock.findMany({ where: { stationId: station.id } });
  for (const item of stock) {
    const rows = await prisma.stationTransaction.findMany({ where: { stockId: item.id, voidedAt: null } });
    const net = rows.reduce((sum, row) => sum + (["stock_in", "production"].includes(row.kind) ? row.quantity : -row.quantity), 0);
    assert.equal(net, item.quantity, `${item.name} movements do not add up to stock on hand`);
  }
});

test("pump readings can be edited and deleted", async () => {
  const pump = await ok("POST", "/pumps", { name: "Pump A", fuelType: "Diesel" });
  const reading = await ok("POST", "/ledger/pumps", { pump: pump.name, day, opening: "1000", closing: "1250.5" });
  await ok("POST", `/ledger/pumps/${reading.id}/edit`, { opening: "1000", closing: "1300" });
  const edited = await prisma.dailyPumpReading.findUnique({ where: { id: reading.id } });
  assert.equal(Number(edited.litres), 300);
  await ok("POST", `/ledger/pumps/${reading.id}/remove`, { reason: "Wrong pump" });
  assert.equal(await prisma.dailyPumpReading.count({ where: { id: reading.id } }), 0);
});

test("fuel shifts accept only fuel staff", async () => {
  const pump = await prisma.stationPump.findFirst({ where: { stationId: station.id } });
  const refused = await api("POST", "/shifts", { employeeId: staff.lpg.id, pumpId: pump.id, price: "180" });
  assert.equal(refused.status, 409);
  const attendant = await ok("POST", "/staff", { name: "Pump Attendant", module: "Fuel" });
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpId: pump.id, price: "180" });
  const clock = await prisma.stationClock.findFirst({ where: { employeeId: attendant.id, clockOut: null } });
  assert.equal(clock.fuelShiftId, shift.id);
});

test("report builder filters by fuel type and saves the chosen columns", async () => {
  const petrol = await ok("POST", "/pumps", { name: "Pump B", fuelType: "Petrol" });
  const attendant = await prisma.employee.findFirst({ where: { stationId: station.id, module: "Fuel" } });
  await ok("POST", "/shifts", { employeeId: attendant.id, pumpId: petrol.id, price: "190" });
  const columns = JSON.stringify({ fuel: ["Pump", "Net (KES)"], sales: ["Date"] });
  const saved = await ok("POST", "/report", { type: "custom", from: day, to: day, fuelType: "Petrol", columns, period: "today" });
  assert.ok(saved.snapshot.shifts.length >= 1);
  assert.ok(saved.snapshot.shifts.every(shift => shift.fuelType === "Petrol"));
  assert.equal(saved.snapshot.transactions.length, 0);
  assert.equal(saved.criteria.columns, columns);
  assert.equal(saved.criteria.period, "today");
  const all = await ok("GET", `/report?type=custom&from=${day}&to=${day}`);
  assert.ok(all.shifts.some(shift => shift.fuelType === "Diesel"));
  assert.ok(all.transactions.length > 0);
  const bad = await api("POST", "/report", { type: "custom", fuelType: "Jet fuel" });
  assert.equal(bad.status, 422);
});
