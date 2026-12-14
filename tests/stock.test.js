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

test("a pump with petrol and diesel nozzles reconciles per nozzle and carries meters forward", async () => {
  const pump = await ok("POST", "/pumps", { name: "Pump C", nozzles: [
    { name: "N1", fuelType: "Petrol", meter: "1000" }, { name: "N2", fuelType: "Diesel", meter: "5000" }] });
  assert.equal(pump.fuelType, "Diesel / Petrol");
  const [petrol, diesel] = pump.nozzles;
  const attendant = await ok("POST", "/staff", { name: "Island Attendant", module: "Fuel" });
  const noPrice = await api("POST", "/shifts", { employeeId: attendant.id, pumpId: pump.id, prices: { Petrol: "200" } });
  assert.equal(noPrice.status, 422);
  const gap = await api("POST", "/shifts", { employeeId: attendant.id, pumpId: pump.id, prices: { Petrol: "200", Diesel: "180" },
    openings: { [petrol.id]: "1003" } });
  assert.equal(gap.status, 422);
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpId: pump.id, prices: { Petrol: "200", Diesel: "180" } });
  assert.equal(shift.price, null);
  assert.deepEqual(shift.nozzles.map(line => [line.nozzleName, Number(line.meterOpening), line.price]), [["N1", 1000, 20000], ["N2", 5000, 18000]]);
  const busy = await api("POST", `/maintain/nozzle/${diesel.id}/remove`, { reason: "Replaced" });
  assert.equal(busy.status, 409);
  const flat = await api("POST", `/shifts/${shift.id}/close`, { closing: "1050", cash: "10000" });
  assert.equal(flat.status, 422);
  const closed = await ok("POST", `/shifts/${shift.id}/close`, { day, cash: "11800", nozzles: [
    { nozzleId: petrol.id, closing: "1050" }, { nozzleId: diesel.id, litres: "10" }] });
  assert.equal(closed.expected, 1180000);
  assert.equal(closed.millilitres, 60000);
  assert.ok(closed.reconciledAt);
  const meters = await prisma.pumpNozzle.findMany({ where: { pumpId: pump.id }, orderBy: { name: "asc" } });
  assert.deepEqual(meters.map(nozzle => Number(nozzle.lastMeter)), [1050, 5010]);
  const closeout = await prisma.stationFuelCloseout.findFirst({ where: { shiftId: shift.id } });
  assert.equal(closeout.nozzles.length, 2);
  const next = await ok("POST", "/shifts", { employeeId: attendant.id, pumpId: pump.id, prices: { Petrol: "200", Diesel: "180" },
    openings: { [diesel.id]: "5012" }, gapNote: "Meter test after calibration" });
  assert.equal(next.nozzles.find(line => line.nozzleName === "N2").gapNote, "Meter test after calibration");
  const diesels = await ok("GET", `/report?type=custom&from=${day}&to=${day}&fuelType=Diesel`);
  assert.ok(diesels.shifts.some(row => row.id === shift.id));
});

test("daily readings on a multi-nozzle pump name the nozzle", async () => {
  const missing = await api("POST", "/ledger/pumps", { pump: "Pump C", day, opening: "1050", closing: "1100" });
  assert.equal(missing.status, 422);
  const reading = await ok("POST", "/ledger/pumps", { pump: "Pump C", nozzle: "N1", day, opening: "1050", closing: "1100" });
  assert.equal(Number(reading.litres), 50);
});

test("closeout CSV takes one row per nozzle for a multi-nozzle shift", async () => {
  const shift = await prisma.stationFuelShift.findFirst({ where: { pumpName: "Pump C", reconciledAt: null, voidedAt: null } });
  const mixed = await api("POST", "/ledger/closeouts/import", { csv: `shiftId,nozzle,day,closing,litres,cash\n${shift.id},N1,${day},1060,,2000\n${shift.id},N2,${day},,5,1` });
  assert.equal(mixed.status, 422);
  const csv = `shiftId,nozzle,day,closing,litres,cash\n${shift.id},N1,${day},1060,,2900\n${shift.id},N2,,,5,`;
  const result = await ok("POST", "/ledger/closeouts/import", { csv });
  assert.equal(result.reconciled, 1);
  const lines = await prisma.stationFuelShiftNozzle.findMany({ where: { shiftId: shift.id }, orderBy: { nozzleName: "asc" } });
  assert.deepEqual(lines.map(line => line.millilitres), [10000, 5000]);
});

test("removed pumps and nozzles free their names for reuse", async () => {
  const pump = await ok("POST", "/pumps", { name: "Pump D", nozzles: [{ name: "N1", fuelType: "Petrol" }, { name: "N2", fuelType: "Diesel" }] });
  const n2 = pump.nozzles.find(nozzle => nozzle.name === "N2");
  await ok("POST", `/maintain/nozzle/${n2.id}/remove`, { reason: "Hose replaced" });
  const again = await ok("POST", `/pumps/${pump.id}/nozzles`, { name: "N2", fuelType: "Kerosene" });
  await ok("POST", `/maintain/nozzle/${again.id}/remove`, { reason: "Wrong fuel" });
  const removed = await prisma.pumpNozzle.findMany({ where: { pumpId: pump.id, archivedAt: { not: null } }, orderBy: { createdAt: "asc" } });
  assert.equal(removed.length, 2);
  assert.match(removed[0].name, /^N2 \(removed \d{1,2} \w{3} \d{4}\)$/);
  assert.match(removed[1].name, /^N2 \(removed .+, #\w{4}\)$/);
  assert.equal((await prisma.stationPump.findUnique({ where: { id: pump.id } })).fuelType, "Petrol");
  await ok("POST", `/maintain/pump/${pump.id}/remove`, { reason: "Dispenser retired" });
  await ok("POST", "/pumps", { name: "Pump D", fuelType: "Diesel" });
});

async function signIn(email, password) {
  const response = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }) });
  assert.equal(response.status, 200);
  return response.headers.getSetCookie().find(value => value.startsWith("refresh_token=")).split(";")[0];
}
const authPost = (path, cookie, body) => fetch(`${base}/api/v1/auth/${path}`, { method: "POST",
  headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });

test("weak manager passwords are refused", async () => {
  for (const password of ["short1", "password123", "onlyletters", "testmanager2026"]) {
    const result = await api("POST", "/managers/create", { name: "Weak", email: "testmanager@test.local", password });
    assert.equal(result.status, 422, password);
  }
});

test("sessions end after the idle limit and the maximum length", async () => {
  const bcrypt = require("bcryptjs");
  await prisma.user.create({ data: { name: "Session Manager", email: "session@test.local", activeRole: "Manager",
    homeLocation: station.id, password: await bcrypt.hash("Forecourt42x", 4) } });
  const fresh = await signIn("session@test.local", "Forecourt42x");
  assert.equal((await authPost("refresh", fresh)).status, 200);

  const idle = await signIn("session@test.local", "Forecourt42x");
  const idleHash = require("node:crypto").createHash("sha256").update(decodeURIComponent(idle.split("=")[1])).digest("hex");
  await prisma.refreshToken.update({ where: { tokenHash: idleHash }, data: { createdAt: new Date(Date.now() - 181 * 60000) } });
  const idleResult = await authPost("refresh", idle);
  assert.equal(idleResult.status, 401);
  assert.equal((await idleResult.json()).code, "SESSION_IDLE");

  const old = await signIn("session@test.local", "Forecourt42x");
  const oldHash = require("node:crypto").createHash("sha256").update(decodeURIComponent(old.split("=")[1])).digest("hex");
  await prisma.refreshToken.update({ where: { tokenHash: oldHash }, data: { sessionCreatedAt: new Date(Date.now() - 13 * 3600000) } });
  assert.equal((await (await authPost("refresh", old)).json()).code, "SESSION_MAX_AGE");

  const leaving = await signIn("session@test.local", "Forecourt42x");
  assert.equal((await authPost("logout", leaving, { reason: "idle" })).status, 200);
  assert.equal((await authPost("refresh", leaving)).status, 401);
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "auth.logout.idle" } }));
});
