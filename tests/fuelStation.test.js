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
  const business = await prisma.business.create({ data: { name: "Fuel Test Business" } });
  station = await prisma.station.create({ data: { name: "Fuel Test Station", businessId: business.id } });
  const admin = await prisma.user.create({ data: { name: "Test Admin", email: "fuel-admin@test.local", activeRole: "Admin", businessId: business.id } });
  token = generateAccessToken({ sub: admin.id, version: 0 });
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  await prisma.$disconnect();
});

const ids = {};

test("set up pumps, readings, tanks, staff, clients and a supplier", async () => {
  await ok("POST", "/fuel-prices", { prices: { Petrol: "180.00", Diesel: "170.00" } });
  const pump = await ok("POST", "/pumps", { name: "Pump 1", fuelType: "Petrol", nozzleCount: 2 });
  ids.pump = pump.id;
  ids.n1 = pump.nozzles[0].id;
  ids.n2 = pump.nozzles[1].id;
  await refused("POST", "/fuel/shifts", { day, label: "Day", startsAt: "06:00", endsAt: "18:00", crew: [] }, /attendant/);
  await ok("POST", `/fuel/nozzles/${ids.n1}/readings`, { electronic: "1000.00", cash: "500000.00", manual: "1000" });
  await ok("POST", `/fuel/nozzles/${ids.n2}/readings`, { electronic: "2000.00", cash: "900000.00", manual: "1999", fuelType: "Diesel" });
  await refused("POST", `/fuel/nozzles/${ids.n2}/readings`, { electronic: "1", cash: "1", manual: "1.5" }, /manual/);
  ids.petrol = (await ok("POST", "/fuel/tanks", { name: "Tank 1", fuelType: "Petrol", capacity: "20000", stock: "5000" })).id;
  ids.diesel = (await ok("POST", "/fuel/tanks", { name: "Tank 2", fuelType: "Diesel", capacity: "20000", stock: "8000" })).id;
  ids.ann = (await ok("POST", "/fuel/staff", { name: "Ann Wanjiru", staffNo: "sf-01", nationalId: "12345678", phone: "0712 345 678", pumpIds: [ids.pump] })).id;
  await refused("POST", "/fuel/staff", { name: "Copy", staffNo: "SF-01" }, /staff number/);
  await refused("POST", "/fuel/staff", { name: "Bad Id", nationalId: "12" }, /national ID/);
  const client = await ok("POST", "/fuel/clients", { name: "Haulage Ltd", contactName: "Peter", creditLimit: "100000", vehicles: "KDA 412M, kcx 908t" });
  ids.client = client.id;
  await refused("POST", "/fuel/clients", { name: "Other", vehicles: "KDA412M" }, /already registered/);
  ids.supplier = (await ok("POST", "/fuel/suppliers", { name: "Savanna Energy", kraPin: "P051234567X", transportMode: "transporter",
    transporterName: "Mwangaza", transportRate: "2.40", fuels: ["Petrol", "Diesel"] })).id;
  await refused("POST", "/fuel/suppliers", { name: "Bad", kraPin: "123" }, /KRA PIN/);
  const setup = await ok("GET", "/fuel/setup");
  assert.equal(setup.staff[0].staffNo, "SF-01");
  assert.deepEqual(setup.staff[0].pumpIds, [ids.pump]);
  assert.equal(setup.shift, null);
});

test("open one shift at a time and block the old pump shift flow", async () => {
  const shift = await ok("POST", "/fuel/shifts", { day, label: "Day", startsAt: "06:00", endsAt: "18:00",
    crew: [{ employeeId: ids.ann, pumpIds: [ids.pump] }], prices: { Petrol: "999.00", Diesel: "999.00" } });
  ids.shift = shift.id;
  assert.equal(shift.number, 1);
  await refused("POST", "/fuel/shifts", { day, label: "Night", startsAt: "18:00", endsAt: "06:00",
    crew: [{ employeeId: ids.ann, pumpIds: [ids.pump] }] }, /already open/);
  await refused("POST", "/shifts", { employeeId: ids.ann, pumpIds: [ids.pump] });
  await refused("POST", `/fuel/nozzles/${ids.n1}/readings`, { electronic: "1", cash: "1", manual: "1" }, /open shift/);
  const setup = await ok("GET", "/fuel/setup");
  assert.equal(setup.shift.nozzles.length, 2);
  assert.equal(Number(setup.shift.nozzles[0].openElectronic), 1000);
});

test("a delivery during the shift counts in its tank check", async () => {
  const purchase = await ok("POST", "/fuel/purchases", { day, supplierId: ids.supplier, tankId: ids.diesel, reference: "dn-1",
    ordered: "1000", received: "998", costPerLitre: "150.00", transportMode: "transporter", transportCost: "2400" });
  assert.equal(purchase.shiftNumber, 1);
  assert.equal(purchase.value, 150000_00);
  const setup = await ok("GET", "/fuel/setup");
  assert.equal(setup.shift.received[ids.diesel], 99800);
  assert.equal(Number(setup.tanks.find(tank => tank.id === ids.diesel).stock), 8000);
});

const sheet = charged => ({
  readings: { [ids.n1]: { e: "1100.00", c: "518000.00", m: "1100" }, [ids.n2]: { e: "2050.00", c: "908500.00", m: "2049" } },
  dips: { [ids.petrol]: { cm: "80.5", stock: "4905.00" }, [ids.diesel]: { stock: "8948.00" } },
  invoices: [{ employeeId: ids.ann, vehicle: "kda 412m", fuelType: "Diesel", litres: "10" }],
  adjustments: [{ employeeId: ids.ann, fuelType: "Petrol", kind: "return", litres: "5", note: "Test can" },
    { employeeId: ids.ann, kind: "expense", category: "Supplies", amount: "300.00", note: "Receipt rolls" }],
  settlements: { [ids.ann]: { cash: "9700.00", mpesa: "12000.00", bank: "1000.00", discount: "100.00", charged } },
});

test("the shift will not close until the attendant balances to zero", async () => {
  await ok("POST", `/fuel/shifts/${ids.shift}/draft`, { sheet: sheet("") });
  assert.ok((await ok("GET", "/fuel/setup")).shift.draft.readings);
  await refused("POST", `/fuel/shifts/${ids.shift}/close`, { sheet: sheet("") }, /Ann Wanjiru is short by KES 800\.00/);
  const broken = sheet("800");
  broken.readings[ids.n1].e = "900";
  await refused("POST", `/fuel/shifts/${ids.shift}/close`, { sheet: broken }, /lower than its opening/);
  const unknown = sheet("800");
  unknown.invoices[0].vehicle = "KZZ 999Z";
  await refused("POST", `/fuel/shifts/${ids.shift}/close`, { sheet: unknown }, /not registered/);
  const spent = sheet("800");
  spent.adjustments[1].category = "Holiday";
  await refused("POST", `/fuel/shifts/${ids.shift}/close`, { sheet: spent }, /spent on/);
  assert.equal(await prisma.stationShift.count({ where: { closedAt: { not: null } } }), 0);
});

test("closing records everything and carries readings to the next shift", async () => {
  await ok("POST", `/fuel/shifts/${ids.shift}/close`, { sheet: sheet("800") });
  const setup = await ok("GET", "/fuel/setup");
  assert.equal(setup.shift, null);
  const n1 = setup.pumps[0].nozzles.find(nozzle => nozzle.id === ids.n1);
  assert.equal(Number(n1.lastMeter), 1100);
  assert.equal(Number(n1.lastCash), 518000);
  assert.equal(n1.lastManual, 1100);
  assert.equal(Number(setup.tanks.find(tank => tank.id === ids.diesel).stock), 8948);
  const { shifts } = await ok("GET", `/fuel/shifts?from=${month.from}&to=${month.to}`);
  assert.equal(shifts.length, 1);
  const [row] = shifts;
  assert.equal(row.litres, 15000);
  assert.equal(row.amount, 26500_00);
  assert.equal(row.charged, 800_00);
  assert.equal(row.expenses, 300_00);
  assert.equal(row.fuel.Petrol.variance, 0);
  assert.equal(row.fuel.Diesel.variance, 0);
  const invoice = await prisma.fleetInvoice.findFirst({ where: { stationShiftId: ids.shift } });
  assert.equal(invoice.total, 1700_00, "valued at 170.00 a litre from the readings, not the 999.00 set price");
  const returned = await prisma.stationShiftAdjustment.findFirst({ where: { shiftId: ids.shift, kind: "return" } });
  assert.equal(returned.value, 900_00, "5 litres at 180.00 from the readings");
  assert.equal(invoice.vehicle, "KDA 412M");
  const next = await ok("POST", "/fuel/shifts", { day, label: "Night", startsAt: "18:00", endsAt: "06:00", crew: [{ employeeId: ids.ann, pumpIds: [ids.pump] }] });
  assert.equal(next.number, 2);
  const lines = await prisma.stationShiftNozzle.findMany({ where: { shiftId: next.id, nozzleId: ids.n1 } });
  assert.equal(Number(lines[0].openElectronic), 1100);
});

test("client payments, statements, staff shortages, reports and balance sheet", async () => {
  await refused("POST", `/fuel/clients/${ids.client}/payments`, { day, method: "Bank", reference: "FT1", amount: "5000" }, /more than/);
  await ok("POST", `/fuel/clients/${ids.client}/payments`, { day, method: "Bank", reference: "ft1", amount: "1000" });
  await refused("POST", `/fuel/clients/${ids.client}/payments`, { day, method: "Bank", reference: "FT1", amount: "100" }, /already recorded/);
  const { clients } = await ok("GET", `/fuel/clients?from=${month.from}&to=${month.to}`);
  assert.equal(clients[0].outstanding, 700_00);
  assert.equal(clients[0].vehicleList.find(vehicle => vehicle.reg === "KDA 412M").litres, 1000);
  const statement = await ok("GET", `/fuel/clients/${ids.client}/statement?from=${month.from}&to=${month.to}`);
  assert.equal(statement.opening, 0);
  assert.equal(statement.closing, 700_00);
  assert.equal(statement.lines.length, 2);
  await refused("POST", `/fuel/staff/${ids.ann}/recoveries`, { amount: "900" }, /owes KES 800\.00/);
  await ok("POST", `/fuel/staff/${ids.ann}/recoveries`, { amount: "300" });
  const { staff } = await ok("GET", `/fuel/staff?from=${month.from}&to=${month.to}`);
  assert.equal(staff[0].owed, 500_00);
  assert.equal(staff[0].charged, 800_00);
  const report = await ok("GET", `/fuel/reports?from=${month.from}&to=${month.to}`);
  assert.equal(report.months.length, 12);
  const current = report.months[11];
  assert.equal(current.month, day.slice(0, 7));
  assert.equal(current.amount, 26500_00);
  assert.equal(current.purchased, 150000_00);
  assert.equal(report.fleet.length, 1);
  const balance = await ok("GET", `/fuel/balance?to=${day}`);
  assert.equal(balance.debtors, 700_00);
  assert.equal(balance.staffOwed, 500_00);
  assert.equal(balance.supplierPayable, 150000_00);
  assert.equal(balance.transportPayable, 2400_00);
  assert.equal(balance.collections.bank, 1000_00 + 1000_00);
  const november = await ok("GET", "/fuel/shifts?from=2026-11-01&to=2026-11-30");
  assert.equal(november.shifts.length, 0);
});

test("station shift hours and fixed assets are kept in setup", async () => {
  assert.deepEqual((await ok("GET", "/fuel/setup")).settings.shifts.map(item => item.label), ["Day", "Night"]);
  const shifts = [{ label: "Morning", startsAt: "05:00", endsAt: "13:00" }, { label: "Evening", startsAt: "13:00", endsAt: "21:00" }, { label: "Night", startsAt: "21:00", endsAt: "05:00" }];
  const saved = await ok("POST", "/fuel/settings", { shifts, fixedAssets: "2500000" });
  assert.deepEqual(saved.shifts, shifts);
  assert.equal((await ok("GET", "/fuel/setup")).settings.fixedAssets, 2500000_00);
  assert.equal((await ok("GET", "/fuel/balance")).fixedAssets, 2500000_00);
  await refused("POST", "/fuel/settings", { shifts: [shifts[0], { ...shifts[1], label: "morning" }] }, /own name/);
});
