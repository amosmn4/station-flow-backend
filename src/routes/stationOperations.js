"use strict";
const { Router } = require("express");
const { createHash, randomBytes } = require("node:crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/prisma");
const bcrypt = require("bcryptjs");
const { config } = require("../config/env");
const { sendManagerNotice } = require("../services/managerEmail");
const { passwordProblem } = require("../utils/passwordPolicy");
const { authenticate } = require("../middleware/auth");

const { registerLedgerRoutes } = require("../services/stationLedger");
const { createNozzleService } = require("../services/pumpNozzles");
const { createPriceService } = require("../services/fuelPrices");
const { registerAccess } = require("../services/accessControl");
const { registerSystem } = require("../services/systemAdmin");
const router = Router();
const modules = ["Fuel", "LPG", "Car Wash", "Auto Services", "Water", "Inventory", "Lubricants"];
const fuelTypes = ["Diesel", "Petrol", "Kerosene"];
const staffModules = ["Fuel", "LPG", "Water", "Auto Services", "Inventory"];
const staffModuleFor = module => ["Car Wash", "Lubricants", "Auto Services"].includes(module) ? "Auto Services" : module;
const stationFields = { id: true, name: true, city: true };

function requireCondition(condition, message, status = 422) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function text(value, label, max = 120) {
  requireCondition(typeof value === "string" && value.trim().length > 0 && value.trim().length <= max,
    `${label} is required (maximum ${max} characters).`);
  return value.trim();
}

function scaled(value, digits, label, limit = 1000000000) {
  const raw = typeof value === "number" || typeof value === "string" ? String(value) : "";
  const pattern = digits ? new RegExp(`^\\d+(?:\\.\\d{1,${digits}})?$`) : /^\d+$/;
  const result = Math.round(Number(raw) * 10 ** digits);
  requireCondition(pattern.test(raw) && result <= limit, `Enter a valid ${label}.`);
  return result;
}

function amount(value, label) {
  return scaled(value, 2, label);
}

function dayStart(value) {
  const date = new Date(`${value}T00:00:00+03:00`);
  requireCondition(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(+date) && new Date(+date + 10800000).toISOString().slice(0, 10) === value,
  "Enter a valid report date.");
  return date;
}

function send(res, data, status = 200) {
  res.status(status).json({ success: true, data });
}

const nozzles = createNozzleService({ requireCondition, text, scaled, fuelTypes });
const prices = createPriceService({ requireCondition, text, amount, fuelTypes });
const lineOrder = { orderBy: [{ pumpName: "asc" }, { nozzleName: "asc" }] };

router.use(authenticate, async (req, res, next) => {
  const user = req.account;
  requireCondition(user?.status === "Active", "This account is unavailable.", 403);
  if (req.method === "POST") {
    requireCondition(req.body && typeof req.body === "object" && !Array.isArray(req.body),
      "Send the form as a JSON object.");
  }
  req.operator = user;
  req.system = user.activeRole === "SystemAdmin";
  if (req.system) {
    requireCondition(req.path.startsWith("/system") || req.path === "/access", "The system admin manages businesses and their owners only.", 403);
    return next();
  }
  const admin = user.activeRole === "Admin";
  requireCondition(user.businessId, "Your account is not linked to a business. Contact Station Flow support.", 403);
  const business = await prisma.business.findUnique({ where: { id: user.businessId } });
  requireCondition(business?.status === "Active", "This business account is suspended. Contact Station Flow support.", 403);
  requireCondition(admin || (user.activeRole === "Manager" && (user.homeLocation || user.allStations)),
    "Your account is not assigned to a station yet. Ask the business owner.", 403);
  req.admin = admin;
  req.business = business;
  req.stationScope = admin || user.allStations ? { businessId: business.id, archivedAt: null } : { id: user.homeLocation, businessId: business.id, archivedAt: null };
  next();
});

const access = registerAccess(router, { prisma, requireCondition, text, send, sendNotice: sendManagerNotice, passwordProblem, bcryptRounds: config.bcryptRounds });
registerSystem(router, { prisma, requireCondition, text, send, sendNotice: sendManagerNotice, passwordProblem, bcryptRounds: config.bcryptRounds, seedRoles: access.seedRoles });

router.get("/stations", async (req, res) => {
  const stations = await prisma.station.findMany({
    where: req.stationScope, select: stationFields, orderBy: { name: "asc" },
  });
  const stationManagers = req.admin ? await prisma.user.findMany({
    where: { homeLocation: { in: stations.map(station => station.id) }, activeRole: "Manager", status: { not: "Inactive" } },
    select: { id: true, name: true, email: true, status: true, homeLocation: true },
    orderBy: { name: "asc" },
  }) : [];
  send(res, { stations, stationManagers, admin: req.admin });
});

router.post("/stations", async (req, res) => {
  requireCondition(req.admin, "Only the business owner can register a station.", 403);
  const name = text(req.body.name, "Station name");
  const city = req.body.city ? text(req.body.city, "Town") : null;
  send(res, await prisma.station.create({
    data: { name, city, businessId: req.business.id }, select: stationFields,
  }), 201);
});

router.use("/stations/:stationId", async (req, res, next) => {
  const station = await prisma.station.findFirst({
    where: { AND: [req.stationScope, { id: req.params.stationId }] },
    select: stationFields,
  });
  requireCondition(station, "Station not found.", 404);
  req.station = station;
  await access.guard(req, res, next);
});

// Every operational write locks its station row before checking or updating state.
// This serializes shift/clock handovers and inventory changes within a station.
async function stationWrite(req, work) {
  return prisma.$transaction(async tx => {
    const stations = await tx.$queryRaw`SELECT id FROM Station WHERE id = ${req.station.id} AND archivedAt IS NULL FOR UPDATE`;
    requireCondition(stations.length, "This station is unavailable.", 409);
    return work(tx, req.station.id);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

router.post("/stations/:stationId/managers", async (req, res) => {
  requireCondition(req.admin, "Only an administrator can invite a station manager.", 403);
  const name = text(req.body.name, "Manager name");
  const email = text(req.body.email, "Email", 190).toLowerCase();
  requireCondition(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
  const token = randomBytes(32).toString("hex");
  await stationWrite(req, async (tx, stationId) => {
    const existing = await tx.user.findUnique({ where: { email } });
    const invite = { inviteToken: createHash("sha256").update(token).digest("hex"), inviteTokenExpiry: new Date(Date.now() + 48 * 3600000) };
    if (existing) {
      requireCondition(existing.status === "Pending" && existing.homeLocation === stationId &&
        existing.activeRole === "Manager",
      "This email is already assigned to another station or an active user.", 409);
      await tx.user.update({ where: { id: existing.id }, data: { name, ...invite } });
      return;
    }
    await tx.user.create({
      data: { name, email, status: "Pending", activeRole: "Manager", homeLocation: stationId, businessId: req.business.id, ...invite },
    });
  });
  send(res, { token }, 201);
});

async function managerPassword(value, email) {
  const problem = passwordProblem(value, email);
  requireCondition(!problem, problem);
  return bcrypt.hash(value, config.bcryptRounds);
}

router.post("/stations/:stationId/managers/create", async (req, res) => {
  requireCondition(req.admin, "Only an administrator can create a station manager.", 403);
  const name = text(req.body.name, "Manager name");
  const email = text(req.body.email, "Email", 190).toLowerCase();
  requireCondition(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
  const password = await managerPassword(req.body.password, email);
  const manager = await stationWrite(req, (tx, stationId) => tx.user.create({
    data: { name, email, password, activeRole: "Manager", homeLocation: stationId, businessId: req.business.id },
    select: { id: true, name: true, email: true },
  }));
  send(res, { manager, emailStatus: await sendManagerNotice(manager, false) }, 201);
});

router.post("/stations/:stationId/managers/:managerId/password", async (req, res) => {
  requireCondition(req.admin, "Only an administrator can reset a manager password.", 403);
  const password = await managerPassword(req.body.password);
  const manager = await stationWrite(req, async (tx, stationId) => {
    const target = await tx.user.findFirst({
      where: { id: req.params.managerId, homeLocation: stationId, activeRole: "Manager", status: { not: "Inactive" } },
      select: { id: true, email: true, name: true },
    });
    requireCondition(target, "Manager not found in this station.", 404);
    await tx.user.update({
      where: { id: target.id },
      data: { password, passwordVersion: { increment: 1 }, status: "Active",
        inviteToken: null, inviteTokenExpiry: null, pinHash: null, loginAttempts: 0, lockedUntil: null },
    });
    await tx.refreshToken.updateMany({ where: { userId: target.id }, data: { revoked: true } });
    await tx.auditLog.create({ data: { userId: req.operator.id, action: "auth.manager.password.reset",
      subject: target.id, detail: "Administrator reset a station manager password." } });
    return target;
  });
  send(res, { emailStatus: await sendManagerNotice(manager, true) });
});

const employeeFields = {
  id: true, name: true, module: true, phone: true,
};

async function findEmployee(tx, stationId, id, module) {
  const employee = await tx.employee.findFirst({
    where: { id: text(id, "Staff member"), stationId, archivedAt: null }, select: employeeFields,
  });
  requireCondition(employee, "Select a staff member from this station.", 404);
  requireCondition(!module || employee.module === staffModuleFor(module), `Select a staff member who works in ${staffModuleFor(module)}.`, 409);
  return employee;
}

router.get("/stations/:stationId/workspace", async (req, res) => {
  const stationId = req.station.id;
  const [pumps, employees, shifts, clocks, stock, fuelPrices] = await Promise.all([
    prisma.stationPump.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" },
      include: { nozzles: { where: { archivedAt: null }, orderBy: { name: "asc" } } } }),
    prisma.employee.findMany({ where: { stationId, archivedAt: null }, select: employeeFields }),
    prisma.stationFuelShift.findMany({
      where: { stationId, voidedAt: null, reconciledAt: null }, orderBy: { openedAt: "asc" },
      include: { closeouts: { orderBy: [{ recordedAt: "desc" }, { id: "desc" }] }, nozzles: lineOrder,
        invoices: { where: { voidedAt: null }, select: { total: true, discount: true } } },
    }),
    prisma.stationClock.findMany({ where: { stationId, clockOut: null } }),
    prisma.stationStock.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
    prices.current(prisma, stationId),
  ]);
  send(res, { pumps, staff: employees, shifts, clocks, stock, prices: fuelPrices });
});

router.post("/stations/:stationId/pumps", async (req, res) => {
  const data = nozzles.pumpFields(req.body);
  const meters = nozzles.newNozzleMeters(req.body);
  send(res, await stationWrite(req, async (tx, stationId) => {
    const pump = await tx.stationPump.create({ data: { stationId, ...data } });
    await nozzles.addNozzles(tx, stationId, pump, meters);
    return tx.stationPump.findUnique({ where: { id: pump.id }, include: { nozzles: { orderBy: { name: "asc" } } } });
  }), 201);
});

nozzles.register(router, { stationWrite, send });
prices.register(router, { prisma, stationWrite, send });

router.post("/stations/:stationId/staff", async (req, res) => {
  const name = text(req.body.name, "Staff name");
  const module = req.body.module || "Fuel";
  requireCondition(staffModules.includes(module), "Choose the module this staff member works in.");
  const phone = req.body.phone ? text(req.body.phone, "Phone", 60) : null;
  send(res, await stationWrite(req, (tx, stationId) => tx.employee.create({
    data: { stationId, name, module, phone },
    select: employeeFields,
  })), 201);
});

router.get("/stations/:stationId/clocks", async (req, res) => {
  const { from, to, employeeId, module, page = "1", size = "20" } = req.query;
  requireCondition(!module || staffModules.includes(module), "Choose a staff module.");
  requireCondition(employeeId === undefined || (typeof employeeId === "string" && employeeId.length <= 40), "Choose a staff member.");
  requireCondition(typeof page === "string" && /^[1-9]\d{0,6}$/.test(page) && ["10", "20", "50"].includes(size), "Choose a valid page.");
  const start = from ? dayStart(from) : undefined;
  const end = to ? new Date(+dayStart(to) + 86400000) : undefined;
  requireCondition(!start || !end || start < end, "End date must be on or after the start date.");
  const where = { stationId: req.station.id, ...(employeeId ? { employeeId } : {}), ...(module ? { employee: { module } } : {}),
    ...(start || end ? { clockIn: { gte: start, lt: end } } : {}) };
  const [rows, total] = await prisma.$transaction([
    prisma.stationClock.findMany({ where, orderBy: [{ clockIn: "desc" }, { id: "desc" }],
      skip: (Number(page) - 1) * Number(size), take: Number(size),
      include: { employee: { select: { module: true } }, shift: { select: { pumpName: true, fuelType: true } } } }),
    prisma.stationClock.count({ where }),
  ]);
  send(res, { rows, total });
});

router.post("/stations/:stationId/clock", async (req, res) => {
  const { employeeId, action } = req.body;
  requireCondition(["in", "out"].includes(action), "Choose clock in or clock out.");
  const clock = await stationWrite(req, async (tx, stationId) => {
    const employee = await findEmployee(tx, stationId, employeeId);
    const active = await tx.stationClock.findFirst({ where: { stationId, employeeId, clockOut: null } });
    if (action === "in") {
      requireCondition(!active, "This staff member is already clocked in.", 409);
      return tx.stationClock.create({ data: { stationId, employeeId, staffName: employee.name } });
    }
    requireCondition(active, "This staff member is already clocked out.", 409);
    const openShift = await tx.stationFuelShift.findFirst({ where: { stationId, employeeId, voidedAt: null, endedAt: null }, select: { id: true } });
    requireCondition(!openShift, "End this staff member’s fuel shift to clock them out.", 409);
    return tx.stationClock.update({ where: { id: active.id }, data: { clockOut: new Date() } });
  });
  send(res, clock);
});

router.post("/stations/:stationId/shifts", async (req, res) => {
  const { employeeId, plannedEnd } = req.body;
  const ids = [...new Set(Array.isArray(req.body.pumpIds) ? req.body.pumpIds : req.body.pumpId ? [req.body.pumpId] : [])];
  requireCondition(ids.length >= 1 && ids.length <= 12 && ids.every(id => typeof id === "string" && id.length <= 40),
    "Select at least one pump for the shift.");
  const end = plannedEnd ? new Date(plannedEnd) : null;
  requireCondition(!end || (Number.isFinite(+end) && end > new Date()), "Planned end must be in the future.");
  const shift = await stationWrite(req, async (tx, stationId) => {
    const pumps = await tx.stationPump.findMany({ where: { id: { in: ids }, stationId, archivedAt: null } });
    requireCondition(pumps.length === ids.length, "Select pumps from this station.", 404);
    const employee = await findEmployee(tx, stationId, employeeId, "Fuel");
    const pending = await tx.stationFuelShift.findFirst({
      where: { stationId, voidedAt: null, reconciledAt: null, OR: [{ submittedAt: { not: null } }, { endedAt: { not: null } }] },
    });
    requireCondition(!pending, `Resolve the variance on ${pending?.pumpName || "the previous shift"} before opening a new shift.`, 409);
    requireCondition(!await tx.stationShift.count({ where: { stationId, closedAt: null } }), "A station shift is open. Use Close shift instead.", 409);
    const busy = await tx.stationFuelShift.findFirst({
      where: { stationId, voidedAt: null, endedAt: null, OR: ids.map(id => nozzles.pumpScope(id)) },
      select: { pumpName: true, staffName: true },
    });
    requireCondition(!busy, `${busy?.pumpName} is already on ${busy?.staffName}'s shift.`, 409);
    const { lines, fuelType, price, pumpName } = await nozzles.openLines(tx, pumps, req.body, await prices.priceMap(tx, stationId));
    const openedAt = new Date();
    const name = employee.name;
    const opened = await tx.stationFuelShift.create({
      data: { stationId, pumpId: ids.length === 1 ? ids[0] : null, employeeId, staffName: name, pumpName, fuelType,
        price, openedAt, plannedEnd: end, openedBy: req.operator.id, nozzles: { create: lines } },
      include: { nozzles: lineOrder },
    });
    const clock = await tx.stationClock.findFirst({ where: { stationId, employeeId, clockOut: null } });
    if (clock) {
      await tx.stationClock.update({ where: { id: clock.id }, data: { fuelShiftId: opened.id } });
    } else {
      await tx.stationClock.create({
        data: { stationId, employeeId, staffName: name, clockIn: openedAt, fuelShiftId: opened.id },
      });
    }
    return opened;
  });
  send(res, shift, 201);
});

registerLedgerRoutes(router, { prisma, stationWrite, requireCondition, text, amount, scaled, dayStart, send, fuelTypes, saveReport, nozzles });
require("../services/fuelStation").registerFuelStation(router, { prisma, stationWrite, requireCondition, text, scaled, amount, dayStart, send, fuelTypes, prices });

const { registerStationWork } = require("../services/stationWork");
const catalogueFields = registerStationWork(router, { prisma, stationWrite, requireCondition, text, scaled, amount, dayStart, send });

router.post("/stations/:stationId/stock", async (req, res) => {
  const { module } = req.body;
  requireCondition(modules.includes(module) && module !== "Fuel", "Choose a stock module.");
  const name = text(req.body.name, "Item name");
  const unit = text(req.body.unit, "Stock unit", 30);
  send(res, await stationWrite(req, async (tx, stationId) => {
    const metadata = await catalogueFields(tx, stationId, req.body);
    if (metadata.sku) requireCondition(!await tx.stationStock.findFirst({ where: { stationId, sku: metadata.sku } }), "This SKU is already in use.", 409);
    return tx.stationStock.create({ data: { stationId, module, name, unit, ...metadata } });
  }), 201);
});

router.post("/stations/:stationId/transactions", async (req, res) => {
  const { module, kind, stockId } = req.body;
  requireCondition(modules.includes(module), "Choose a station module.");
  requireCondition(["sale", "expense", "stock_in", "stock_out", "production"].includes(kind), "Choose a transaction type.");
  requireCondition(kind !== "sale" || module !== "Fuel", "Record fuel sales by closing the fuel shift.");
  const isStockMovement = ["stock_in", "stock_out", "production"].includes(kind);
  requireCondition(kind !== "production" || module === "Water", "Production applies only to water stock.");
  const discount = kind === "sale" ? amount(req.body.discount || "0", "discount") : 0;
  const cash = kind === "sale" ? amount(req.body.cash, "cash amount") : 0;
  const mpesa = kind === "sale" ? amount(req.body.mpesa, "M-Pesa amount") : 0;
  const expense = kind === "expense" ? amount(req.body.expense, "expense amount") : 0;
  requireCondition(kind !== "sale" || cash + mpesa > 0, "Enter a payment amount.");
  requireCondition(kind !== "expense" || expense > 0, "Enter an expense amount greater than zero.");
  const transaction = await stationWrite(req, async (tx, stationId) => {
    requireCondition(!isStockMovement || module !== "Fuel", "Stock movements require a stock module.");
    const needsStock = isStockMovement || kind === "sale";
    const allowedStockModules = kind === "sale" && module !== "Inventory" ? [module, "Inventory"] : [module];
    const stock = needsStock ? await tx.stationStock.findFirst({
      where: { id: text(stockId, "Stock item"), stationId, module: { in: allowedStockModules }, archivedAt: null },
    }) : null;
    requireCondition(!needsStock || stock, "Select a stock item from this module.", 404);
    const quantity = stock ? scaled(req.body.quantity, 0, "whole stock quantity") : null;
    if (stock) {
      requireCondition(quantity > 0, "Quantity must be greater than zero.");
      if (["sale", "stock_out"].includes(kind)) requireCondition(quantity <= stock.quantity,
        `Stock is insufficient. Only ${stock.quantity} ${stock.unit} available for ${stock.name}.`, 409);
      const balance = ["stock_in", "production"].includes(kind) ? stock.quantity + quantity : stock.quantity - quantity;
      requireCondition(balance >= 0 && balance <= 1000000000, "This movement would leave an invalid stock balance.", 409);
      await tx.stationStock.update({ where: { id: stock.id }, data: { quantity: balance } });
    }
    const employee = kind === "sale" && req.body.employeeId ? await findEmployee(tx, stationId, req.body.employeeId, module) : null;
    return tx.stationTransaction.create({
      data: { stationId, module, kind, stockId: stock?.id, quantity,
        description: stock
          ? `${stock.name} (${stock.unit})${kind === "sale" && req.body.description ? " · " + text(req.body.description, "Service or sale details", 60) : ""}`.slice(0, 191)
          : text(req.body.description, "Description"),
        cash, mpesa, expense, discount, employeeId: employee?.id, staffName: employee?.name, recordedBy: req.operator.id },
    });
  });
  send(res, transaction, 201);
});

router.get("/stations/:stationId/transactions", async (req, res) => {
  const { module, kind, from, to, q, page = "1", size = "20" } = req.query;
  const groups = { sales: ["sale"], movements: ["stock_in", "stock_out", "sale", "production"], production: ["production"], sold: ["sale"], stock_in: ["stock_in", "production"], stock_out: ["stock_out"] };
  requireCondition(typeof kind === "string" && Object.hasOwn(groups, kind), "Choose a transaction type.");
  requireCondition(modules.includes(module) || (module === "all" && kind !== "production"),
    "Choose a station module.");
  requireCondition(typeof page === "string" && /^[1-9]\d{0,6}$/.test(page) &&
    ["10", "20", "50"].includes(size), "Choose a valid page.");
  requireCondition(q === undefined || (typeof q === "string" && q.length <= 120), "Search must be at most 120 characters.");
  const start = from ? dayStart(from) : undefined;
  const end = to ? new Date(+dayStart(to) + 86400000) : undefined;
  requireCondition(!start || !end || start < end, "End date must be on or after the start date.");
  const query = {
    stationId: req.station.id, voidedAt: null, ...(module === "all" ? {} : { OR: [{ module }, { stock: { module } }] }), kind: { in: groups[kind] },
    ...(["movements", "sold"].includes(kind) ? { stockId: { not: null } } : {}),
    ...(q?.trim() ? { description: { contains: q.trim() } } : {}),
    ...(start || end ? { recordedAt: { gte: start, lt: end } } : {}),
  };
  const [rows, total] = await prisma.$transaction([
    prisma.stationTransaction.findMany({ where: query, orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
      skip: (Number(page) - 1) * Number(size), take: Number(size) }),
    prisma.stationTransaction.count({ where: query }),
  ]);
  send(res, { rows, total });
});

router.get("/stations/:stationId/fuel-sales", async (req, res) => {
  const { from, to, pumpId, fuelType } = req.query;
  requireCondition(!fuelType || fuelTypes.includes(fuelType), "Choose a fuel type.");
  requireCondition(pumpId === undefined || (typeof pumpId === "string" && pumpId.length <= 40), "Choose a pump.");
  const start = from ? dayStart(from) : undefined;
  const end = to ? new Date(+dayStart(to) + 86400000) : undefined;
  requireCondition(!start || !end || start < end, "End date must be on or after the start date.");
  const period = { gte: start, lt: end };
  const dateKeys = { gte: from || undefined, lte: to || undefined };
  const shifts = await prisma.stationFuelShift.findMany({
    where: { stationId: req.station.id, voidedAt: null, ...nozzles.shiftScope({ pumpId, fuelType }),
      ...(start || end ? { OR: [{ saleDay: dateKeys }, { saleDay: null, endedAt: period }, { saleDay: null, endedAt: null, openedAt: period }] } : {}) },
    include: { nozzles: lineOrder },
    orderBy: { openedAt: "desc" },
    take: 2000,
  });
  send(res, shifts);
});

async function buildReport(req, res, criteria, persist = false) {
  const stationId = req.station.id;
  const { from, to, type, employeeId, shiftId, module, pumpId, fuelType, columns, period: periodLabel } = criteria;
  requireCondition(!fuelType || fuelTypes.includes(fuelType), "Choose a fuel type.");
  requireCondition(!pumpId || (typeof pumpId === "string" && pumpId.length <= 40), "Choose a pump.");
  requireCondition(!columns || (typeof columns === "string" && columns.length <= 2000), "Choose report columns.");
  requireCondition(!periodLabel || (typeof periodLabel === "string" && periodLabel.length <= 40), "Choose a report period.");
  const fuelScope = nozzles.shiftScope({ pumpId, fuelType });
  requireCondition(["daily", "monthly", "custom", "staff", "shift", "finance", "module"].includes(type),
    "Choose a report type.");
  requireCondition(!module || modules.includes(module), "Choose a station module.");
  if (type === "shift" && shiftId) {
    const shift = await prisma.stationFuelShift.findFirst({
      where: { id: text(shiftId, "Shift"), stationId },
      include: { closeouts: { orderBy: [{ recordedAt: "asc" }, { id: "asc" }] }, nozzles: lineOrder },
    });
    requireCondition(shift, "Shift not found.", 404);
    return send(res, { shifts: [shift], clocks: [], transactions: [] });
  }
  const start = from ? dayStart(from) : undefined;
  const end = to ? new Date(+dayStart(to) + 86400000) : undefined;
  requireCondition(!start || !end || start < end, "End date must be on or after the start date.");
  const period = start || end ? { gte: start, lt: end } : undefined;
  const dateKeys = from || to ? { gte: from || undefined, lte: to || undefined } : undefined;
  const staff = employeeId ? { employeeId: text(employeeId, "Staff member") } : {};
  const [shifts, clocks, transactions, collections, standaloneInvoices] = await Promise.all([
    module && module !== "Fuel" ? [] : prisma.stationFuelShift.findMany({
      where: type === "finance" ? { stationId, voidedAt: null, reconciledAt: { not: null }, ...fuelScope, ...staff,
        ...(period ? { OR: [{ saleDay: dateKeys }, { saleDay: null, reconciledAt: period }] } : {}) }
        : { stationId, voidedAt: null, ...staff, ...fuelScope, ...(period ? { OR: [{ saleDay: dateKeys }, { saleDay: null, endedAt: period }, { saleDay: null, endedAt: null, openedAt: period }] } : {}) },
      include: { nozzles: lineOrder, ...(persist ? { closeouts: { orderBy: { recordedAt: "asc" } } } : {}) },
      orderBy: { openedAt: "desc" },
    }),
    type === "staff" ? prisma.stationClock.findMany({
      where: { stationId, ...staff, ...(end ? { clockIn: { lt: end } } : {}), ...(start ? { OR: [{ clockOut: null }, { clockOut: { gt: start } }] } : {}) },
      orderBy: { clockIn: "desc" },
    }) : [],
    type === "shift" || pumpId || fuelType ? [] : prisma.stationTransaction.findMany({
      where: { stationId, voidedAt: null, recordedAt: period, ...(module ? { module } : {}),
        ...(type === "finance" ? { kind: { in: ["sale", "expense"] } } : {}),
        ...(employeeId ? { ...staff, kind: "sale" } : {}) },
      orderBy: { recordedAt: "desc" },
    }),
    (type === "finance" && !module) ? prisma.fleetPayment.findMany({
      where: { stationId, voidedAt: null, paidAt: period }, select: { paidAt: true, amount: true, method: true },
    }) : [],
    (type === "finance" && !module) ? prisma.fleetInvoice.aggregate({
      where: { stationId, voidedAt: null, shiftId: null, issuedAt: period }, _sum: { total: true },
    }) : null,
  ]);
  const snapshot = { shifts, clocks, transactions, collections, standaloneBilled: standaloneInvoices?._sum.total ?? 0 };
  if (!persist) return send(res, snapshot);
  const scope = module || (type === "staff" || type === "finance" ? type : "operations");
  const saved = await saveReport(req, scope, { from: from || "", to: to || "", type, module: module || "", employeeId: employeeId || "",
    pumpId: pumpId || "", fuelType: fuelType || "", columns: columns || "", period: periodLabel || "" }, snapshot);
  send(res, saved, 201);
}

function saveReport(req, scope, criteria, snapshot) {
  return prisma.savedStationReport.create({ data: { stationId: req.station.id, createdBy: req.operator.id,
    scope, criteria, snapshot: JSON.parse(JSON.stringify(snapshot)) } });
}
router.get("/stations/:stationId/report", (req, res) => buildReport(req, res, req.query));
router.post("/stations/:stationId/report", (req, res) => buildReport(req, res, req.body, true));
router.get("/stations/:stationId/saved-reports", async (req, res) => {
  const scope = typeof req.query.scope === "string" ? req.query.scope : undefined;
  send(res, await prisma.savedStationReport.findMany({ where: { stationId: req.station.id, scope },
    select: { id: true, scope: true, criteria: true, createdAt: true }, orderBy: { createdAt: "desc" } }));
});
router.get("/stations/:stationId/saved-reports/:id", async (req, res) => {
  const row = await prisma.savedStationReport.findFirst({ where: { stationId: req.station.id, id: req.params.id } });
  requireCondition(row, "Report not found.", 404);
  send(res, row);
});

router.delete("/stations/:stationId/saved-reports/:id", async (req, res) => {
  await stationWrite(req, async (tx, stationId) => {
    const deleted = await tx.savedStationReport.deleteMany({ where: { stationId, id: req.params.id } });
    requireCondition(deleted.count === 1, "Report not found.", 404);
    await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.report.delete",
      subject: req.params.id, detail: "Saved report deleted." } });
  });
  send(res, { id: req.params.id });
});

require("../services/stationMaintenance").registerMaintenance(router, {
  stationWrite, requireCondition, text, amount, send, fuelTypes, staffModules, nozzles,
});

module.exports = router;
