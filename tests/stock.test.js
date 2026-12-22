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

let server, base, token, station, business;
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
  business = await prisma.business.create({ data: { name: "Test Business" } });
  station = await prisma.station.create({ data: { name: "Test Station", businessId: business.id } });
  const admin = await prisma.user.create({ data: { name: "Test Admin", email: "admin@test.local", activeRole: "Admin", businessId: business.id } });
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

test("fuel shifts need a price set once under Prices and accept only fuel staff", async () => {
  const pump = await prisma.stationPump.findFirst({ where: { stationId: station.id } });
  const attendant = await ok("POST", "/staff", { name: "Pump Attendant", module: "Fuel" });
  const unpriced = await api("POST", "/shifts", { employeeId: attendant.id, pumpIds: [pump.id] });
  assert.equal(unpriced.status, 409);
  const set = await ok("POST", "/fuel-prices", { prices: { Diesel: "180", Petrol: "190" } });
  assert.equal(set.changed, 2);
  assert.equal((await ok("POST", "/fuel-prices", { prices: { Diesel: "180" } })).changed, 0);
  const refused = await api("POST", "/shifts", { employeeId: staff.lpg.id, pumpIds: [pump.id] });
  assert.equal(refused.status, 409);
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [pump.id] });
  assert.equal(shift.price, 18000);
  const clock = await prisma.stationClock.findFirst({ where: { employeeId: attendant.id, clockOut: null } });
  assert.equal(clock.fuelShiftId, shift.id);
});

test("report builder filters by fuel type and saves the chosen columns", async () => {
  const petrol = await ok("POST", "/pumps", { name: "Pump B", fuelType: "Petrol" });
  const attendant = await prisma.employee.findFirst({ where: { stationId: station.id, module: "Fuel" } });
  await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [petrol.id] });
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

test("one shift covers several pumps, reconciles per nozzle and carries meters forward", async () => {
  const petrol = await ok("POST", "/pumps", { name: "Pump C", fuelType: "Petrol", nozzleCount: 2, meters: ["1000", "2000"] });
  const diesel = await ok("POST", "/pumps", { name: "Pump E", fuelType: "Diesel", meters: ["5000"] });
  const [c1, c2] = petrol.nozzles;
  const [e1] = diesel.nozzles;
  assert.deepEqual(petrol.nozzles.map(nozzle => [nozzle.name, nozzle.fuelType]), [["N1", "Petrol"], ["N2", "Petrol"]]);
  const attendant = await ok("POST", "/staff", { name: "Island Attendant", module: "Fuel" });
  const pumpB = await prisma.stationPump.findFirst({ where: { stationId: station.id, name: "Pump B" } });
  const busy = await api("POST", "/shifts", { employeeId: attendant.id, pumpIds: [petrol.id, pumpB.id] });
  assert.equal(busy.status, 409);
  assert.match(busy.message, /Pump B is already on Pump Attendant's shift/);
  const gap = await api("POST", "/shifts", { employeeId: attendant.id, pumpIds: [petrol.id, diesel.id], openings: { [c1.id]: "1003" } });
  assert.equal(gap.status, 422);
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [diesel.id, petrol.id] });
  assert.equal(shift.price, null);
  assert.equal(shift.pumpName, "Pump C, Pump E");
  assert.deepEqual(shift.nozzles.map(line => [line.pumpName, line.nozzleName, Number(line.meterOpening), line.price]),
    [["Pump C", "N1", 1000, 19000], ["Pump C", "N2", 2000, 19000], ["Pump E", "N1", 5000, 18000]]);
  const removing = await api("POST", `/maintain/nozzle/${e1.id}/remove`, { reason: "Replaced" });
  assert.equal(removing.status, 409);
  const flat = await api("POST", `/shifts/${shift.id}/close`, { closing: "1050", cash: "10000" });
  assert.equal(flat.status, 422);
  const closed = await ok("POST", `/shifts/${shift.id}/close`, { day, cash: "13200", nozzles: [
    { nozzleId: c1.id, closing: "1050" }, { nozzleId: c2.id, litres: "10" }, { nozzleId: e1.id, closing: "5010" }] });
  assert.equal(closed.expected, 1320000);
  assert.equal(closed.millilitres, 70000);
  assert.ok(closed.reconciledAt);
  const meters = await prisma.pumpNozzle.findMany({ where: { pumpId: { in: [petrol.id, diesel.id] } }, include: { pump: true } });
  assert.deepEqual(meters.map(nozzle => `${nozzle.pump.name} ${nozzle.name} ${Number(nozzle.lastMeter)}`).sort(),
    ["Pump C N1 1050", "Pump C N2 2010", "Pump E N1 5010"]);
  const closeout = await prisma.stationFuelCloseout.findFirst({ where: { shiftId: shift.id } });
  assert.equal(closeout.nozzles.length, 3);
  const listed = await ok("GET", `/fuel-sales?from=${day}&to=${day}&pumpId=${diesel.id}`);
  assert.ok(JSON.stringify(listed).includes(shift.id));
  const next = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [petrol.id],
    openings: { [c2.id]: "2012" }, gapNote: "Meter test after calibration" });
  assert.equal(next.nozzles.find(line => line.nozzleName === "N2").gapNote, "Meter test after calibration");
  const diesels = await ok("GET", `/report?type=custom&from=${day}&to=${day}&fuelType=Diesel`);
  assert.ok(diesels.shifts.some(row => row.id === shift.id));
});

test("a new price applies to shifts opened after it", async () => {
  await ok("POST", "/fuel-prices", { prices: { Diesel: "185.50" }, note: "Monthly review" });
  const prices = await ok("GET", "/fuel-prices");
  assert.equal(prices.current.find(row => row.fuelType === "Diesel").price, 18550);
  assert.equal(prices.history.length, 3);
  const pump = await prisma.stationPump.findFirst({ where: { stationId: station.id, name: "Pump E" } });
  const attendant = await prisma.employee.findFirst({ where: { stationId: station.id, name: "Island Attendant" } });
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [pump.id] });
  assert.equal(shift.nozzles[0].price, 18550);
  const old = await prisma.stationFuelShiftNozzle.findFirst({ where: { pumpId: pump.id, shiftId: { not: shift.id } } });
  assert.equal(old.price, 18000);
});

test("a per-litre price discount is kept on the shift and taken off at closing", async () => {
  const tooBig = await api("POST", "/fuel-prices", { prices: { Petrol: "190" }, discounts: { Petrol: "190" } });
  assert.equal(tooBig.status, 422);
  assert.equal((await ok("POST", "/fuel-prices", { prices: { Petrol: "190" }, discounts: { Petrol: "2" } })).changed, 1);
  const pump = await ok("POST", "/pumps", { name: "Pump G", fuelType: "Petrol", meters: ["100"] });
  const attendant = await ok("POST", "/staff", { name: "Discount Attendant", module: "Fuel" });
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [pump.id] });
  assert.deepEqual([shift.nozzles[0].price, shift.nozzles[0].discount], [19000, 200]);
  const closed = await ok("POST", `/shifts/${shift.id}/close`, { day, cash: "1880", nozzles: [{ nozzleId: pump.nozzles[0].id, closing: "110" }] });
  assert.equal(closed.expected, 190000);
  assert.equal(closed.discount, 2000);
  assert.ok(closed.reconciledAt);
});

test("a fleet client's per-litre discount comes off fuel invoices and balances the shift", async () => {
  const client = await ok("POST", "/ledger/clients", { name: "Haulage Ltd", discount: "3" });
  assert.equal(client.discount, 300);
  const pump = await prisma.stationPump.findFirst({ where: { stationId: station.id, name: "Pump G" } });
  const attendant = await prisma.employee.findFirst({ where: { stationId: station.id, name: "Discount Attendant" } });
  const shift = await ok("POST", "/shifts", { employeeId: attendant.id, pumpIds: [pump.id] });
  const invoice = await ok("POST", "/ledger/invoices", { clientCode: client.code, shiftId: shift.id, fuelType: "Petrol", litres: "20",
    description: "Truck KDA 001A", day });
  assert.deepEqual([invoice.gross, invoice.fleetDiscount, invoice.discount, invoice.total], [376000, 6000, 6000, 370000]);
  await ok("POST", `/maintain/client/${client.id}/edit`, { name: client.name, discount: "4.5" });
  assert.equal((await prisma.fleetClient.findUnique({ where: { id: client.id } })).discount, 450);
  const closed = await ok("POST", `/shifts/${shift.id}/close`, { day, cash: "0", nozzles: [{ nozzleId: shift.nozzles[0].nozzleId, closing: "130" }] });
  assert.equal(closed.discount, 10000);
  assert.ok(closed.reconciledAt);
});

test("daily readings on a multi-nozzle pump name the nozzle", async () => {
  const missing = await api("POST", "/ledger/pumps", { pump: "Pump C", day, opening: "1050", closing: "1100" });
  assert.equal(missing.status, 422);
  const reading = await ok("POST", "/ledger/pumps", { pump: "Pump C", nozzle: "N1", day, opening: "1050", closing: "1100" });
  assert.equal(Number(reading.litres), 50);
});

test("editing a pump adds nozzles and changes its fuel only when no shift is open", async () => {
  const pumpC = await prisma.stationPump.findFirst({ where: { stationId: station.id, name: "Pump C" } });
  const blocked = await api("POST", `/pumps/${pumpC.id}/settings`, { name: "Pump C", fuelType: "Petrol", addMeters: ["300"] });
  assert.equal(blocked.status, 409);
  const renamed = await ok("POST", `/pumps/${pumpC.id}/settings`, { name: "Pump C1", fuelType: "Petrol" });
  assert.equal(renamed.name, "Pump C1");
  const pump = await ok("POST", "/pumps", { name: "Pump F", fuelType: "Kerosene" });
  const edited = await ok("POST", `/pumps/${pump.id}/settings`, { name: "Pump F", fuelType: "Diesel", addMeters: ["10", ""] });
  assert.deepEqual(edited.nozzles.map(nozzle => [nozzle.name, nozzle.fuelType, nozzle.lastMeter === null ? null : Number(nozzle.lastMeter)]),
    [["N1", "Diesel", null], ["N2", "Diesel", 10], ["N3", "Diesel", null]]);
  const tooMany = await api("POST", `/pumps/${pump.id}/settings`, { name: "Pump F", fuelType: "Diesel", addMeters: Array(10).fill("") });
  assert.equal(tooMany.status, 422);
});

test("removed pumps and nozzles free their names for reuse", async () => {
  const pump = await ok("POST", "/pumps", { name: "Pump D", fuelType: "Petrol", nozzleCount: 2 });
  const n2 = pump.nozzles.find(nozzle => nozzle.name === "N2");
  await ok("POST", `/maintain/nozzle/${n2.id}/remove`, { reason: "Hose replaced" });
  const again = (await ok("POST", `/pumps/${pump.id}/settings`, { name: "Pump D", fuelType: "Petrol", addMeters: [""] }))
    .nozzles.find(nozzle => nozzle.name === "N2");
  await ok("POST", `/maintain/nozzle/${again.id}/remove`, { reason: "Wrong hose" });
  const removed = await prisma.pumpNozzle.findMany({ where: { pumpId: pump.id, archivedAt: { not: null } }, orderBy: { createdAt: "asc" } });
  assert.equal(removed.length, 2);
  assert.match(removed[0].name, /^N2 \(removed \d{1,2} \w{3} \d{4}\)$/);
  assert.match(removed[1].name, /^N2 \(removed .+, #\w{4}\)$/);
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
    homeLocation: station.id, businessId: business.id, password: await bcrypt.hash("Forecourt42x", 4) } });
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
