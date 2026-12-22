"use strict";

const { nextReference } = require("./references");
const { registerFuelImport } = require("./fuelImport");

const kenyaDay = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(new Date());
const hundredths = value => value == null ? null : Math.round(Number(value) * 100);
const decimal = value => value == null ? null : value / 100;
const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const filled = value => value !== undefined && value !== null && String(value).trim() !== "";
const plate = value => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const plates = list => String(list ?? "").split(",").map(item => item.trim().toUpperCase().replace(/\s+/g, " ")).filter(Boolean);
const shillings = cents => (cents / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sum = (rows, pick) => rows.reduce((total, row) => total + (pick(row) || 0), 0);
const methods = ["Cash", "M-Pesa", "Card", "Bank"];
const defaultShifts = [{ label: "Day", startsAt: "06:00", endsAt: "18:00" }, { label: "Night", startsAt: "18:00", endsAt: "06:00" }];
const shiftPlanOf = station => Array.isArray(station?.shiftPlan) && station.shiftPlan.length ? station.shiftPlan : defaultShifts;
const expenseCategories = ["Repairs", "Supplies", "Transport", "Airtime", "Meals", "Cleaning", "Security", "Other"];

function monthBounds(day) {
  const [year, month] = day.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${day.slice(0, 7)}-01`, to: `${day.slice(0, 7)}-${String(last).padStart(2, "0")}` };
}

function previousMonths(day, count) {
  const [year, month] = day.split("-").map(Number);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (count - 1 - index), 1));
    return date.toISOString().slice(0, 7);
  });
}

function registerFuelStation(router, { prisma, stationWrite, requireCondition: ensure, text, scaled, amount, dayStart, send, fuelTypes, prices }) {
  const root = "/stations/:stationId/fuel";
  const optional = (value, label, max = 190) => filled(value) ? text(String(value), label, max) : null;
  const money = (value, label) => filled(value) ? amount(String(value).trim(), label) : 0;
  const litres = (value, label) => scaled(String(value ?? "").trim(), 2, label, 100000000);

  function day(value, label = "date") {
    const given = typeof value === "string" ? value : "";
    ensure(/^\d{4}-\d{2}-\d{2}$/.test(given), `Enter a valid ${label}.`);
    dayStart(given);
    return given;
  }

  function period(query) {
    if (!filled(query.from) && !filled(query.to)) return monthBounds(kenyaDay());
    const from = day(query.from, "start date");
    const to = day(query.to, "end date");
    ensure(from <= to, "End date must be on or after the start date.");
    return { from, to };
  }

  const endOf = value => new Date(+dayStart(value) + 86400000);

  async function openShift(db, stationId) {
    return db.stationShift.findFirst({ where: { stationId, closedAt: null }, include: { nozzles: { orderBy: [{ pumpName: "asc" }, { nozzleName: "asc" }] } } });
  }

  async function receivedFor(db, shiftId) {
    const rows = await db.fuelPurchase.findMany({ where: { stationShiftId: shiftId, voidedAt: null }, select: { tankId: true, received: true } });
    const map = {};
    for (const row of rows) map[row.tankId] = (map[row.tankId] ?? 0) + hundredths(row.received);
    return map;
  }

  async function nozzleLocked(db, stationId, pumpId) {
    const station = await db.stationShiftNozzle.count({ where: { pumpId, shift: { stationId, closedAt: null } } });
    return station > 0;
  }

  function evaluate({ shift, tanks, received, clients, sheet }) {
    const input = record(sheet);
    const readings = record(input.readings);
    const dips = record(input.dips);
    const pays = record(input.settlements);
    const invoices = Array.isArray(input.invoices) ? input.invoices.map(record) : [];
    const adjustments = Array.isArray(input.adjustments) ? input.adjustments.map(record) : [];
    ensure(invoices.length <= 300 && adjustments.length <= 300, "The closing sheet has too many lines.");
    const crew = Array.isArray(shift.crew) ? shift.crew : [];
    const people = new Map(crew.map(member => [member.employeeId, { ...member, expected: 0, returns: 0, internalUse: 0, expenses: 0, invoices: 0 }]));
    const fuel = {};
    const fuelRow = type => fuel[type] ??= { litres: 0, amount: 0, returns: 0, internal: 0, tankSold: 0, hasTank: false };
    const value = (centilitres, type) => {
      const row = fuel[type];
      ensure(row && row.litres > 0, `No ${type} went through the pumps on this shift, so its value cannot be worked out from the readings.`);
      return Math.round(centilitres * row.amount / row.litres);
    };
    const person = (id, label) => {
      ensure(people.has(id), `${label}: choose an attendant on this shift.`);
      return people.get(id);
    };

    const nozzles = shift.nozzles.map(line => {
      const entry = record(readings[line.nozzleId]);
      const label = `${line.pumpName} ${line.nozzleName}`;
      const openE = hundredths(line.openElectronic), openC = hundredths(line.openCash), openM = line.openManual;
      const electronic = scaled(String(entry.e ?? "").trim(), 2, `${label} electronic reading`, 99999999999999);
      const cash = scaled(String(entry.c ?? "").trim(), 2, `${label} cash reading`, 999999999999999);
      const manual = scaled(String(entry.m ?? "").trim(), 0, `${label} manual reading (whole number)`, 2000000000);
      ensure(electronic >= openE, `${label}: the electronic reading is lower than its opening.`);
      ensure(cash >= openC, `${label}: the cash reading is lower than its opening.`);
      ensure(manual >= openM, `${label}: the manual reading is lower than its opening.`);
      const sold = electronic - openE, takings = cash - openC;
      const row = fuelRow(line.fuelType);
      row.litres += sold;
      row.amount += takings;
      person(line.employeeId, label).expected += takings;
      return { line, electronic, cash, manual, sold, takings };
    });

    const tankRows = tanks.map(tank => {
      const entry = record(dips[tank.id]);
      const closing = scaled(String(entry.stock ?? "").trim(), 2, `${tank.name} actual stock`, 10000000000);
      const capacity = hundredths(tank.capacity);
      ensure(closing <= capacity, `${tank.name}: actual stock is more than the tank holds.`);
      const dipCm = filled(entry.cm) ? scaled(String(entry.cm).trim(), 1, `${tank.name} dip`, 1000000) : null;
      const opening = hundredths(tank.stock), inflow = received[tank.id] ?? 0;
      const sold = opening + inflow - closing;
      const row = fuelRow(tank.fuelType);
      row.tankSold += sold;
      row.hasTank = true;
      return { tank, opening, received: inflow, closing, dipCm, sold };
    });

    const adjustmentRows = adjustments.map((entry, index) => {
      const label = `Return, internal use or expense line ${index + 1}`;
      ensure(["return", "internal", "expense"].includes(entry.kind), `${label}: choose returned to tank, internal fuel or expense.`);
      if (entry.kind === "expense") {
        const owner = person(entry.employeeId, label);
        ensure(expenseCategories.includes(entry.category), `${label}: choose what the money was spent on.`);
        const spent = money(entry.amount, `${label} amount`);
        ensure(spent > 0, `${label}: enter the amount spent.`);
        owner.expenses += spent;
        return { employeeId: owner.employeeId, staffName: owner.name, fuelType: "", kind: "expense", category: entry.category,
          litres: 0, value: spent, note: text(String(entry.note ?? ""), `${label} details`, 190) };
      }
      ensure(fuelTypes.includes(entry.fuelType), `${label}: choose a fuel type.`);
      const owner = person(entry.employeeId, label);
      const amountL = litres(entry.litres, `${label} litres`);
      ensure(amountL > 0, `${label}: enter the litres.`);
      const worth = value(amountL, entry.fuelType);
      owner[entry.kind === "return" ? "returns" : "internalUse"] += worth;
      fuelRow(entry.fuelType)[entry.kind === "return" ? "returns" : "internal"] += amountL;
      return { employeeId: owner.employeeId, staffName: owner.name, fuelType: entry.fuelType, kind: entry.kind,
        litres: amountL, value: worth, note: optional(entry.note, `${label} note`) };
    });

    const invoiceRows = invoices.map((entry, index) => {
      const label = `Fleet invoice ${index + 1}`;
      const vehicle = text(String(entry.vehicle ?? ""), `${label} vehicle registration`, 30).toUpperCase().replace(/\s+/g, " ");
      const client = clients.find(item => plates(item.vehicles).some(reg => plate(reg) === plate(vehicle)));
      ensure(client, `${label}: ${vehicle} is not registered to a fleet client.`);
      ensure(fuelTypes.includes(entry.fuelType), `${label}: choose a fuel type.`);
      const owner = person(entry.employeeId, label);
      const amountL = litres(entry.litres, `${label} litres`);
      ensure(amountL > 0, `${label}: enter the litres.`);
      const gross = value(amountL, entry.fuelType);
      owner.invoices += gross;
      return { client, vehicle, fuelType: entry.fuelType, litres: amountL, gross, employeeId: owner.employeeId };
    });

    const settlements = [...people.values()].map(member => {
      const entry = record(pays[member.employeeId]);
      const parts = {
        cash: money(entry.cash, `${member.name} cash`), mpesa: money(entry.mpesa, `${member.name} M-Pesa`),
        bank: money(entry.bank, `${member.name} bank or card`), discount: money(entry.discount, `${member.name} discounts`),
        charged: money(entry.charged, `${member.name} charged to staff`),
      };
      const accounted = parts.cash + parts.mpesa + parts.bank + parts.discount + parts.charged + member.returns + member.internalUse + member.expenses + member.invoices;
      return { employeeId: member.employeeId, staffName: member.name, pumps: (member.pumpNames ?? []).join(", ").slice(0, 191),
        expected: member.expected, returns: member.returns, internalUse: member.internalUse, expenses: member.expenses, invoices: member.invoices,
        ...parts, variance: accounted - member.expected };
    });
    for (const row of settlements) {
      ensure(row.variance === 0, `${row.staffName} is ${row.variance < 0 ? "short" : "over"} by KES ${shillings(Math.abs(row.variance))}. Every attendant must balance to 0.00.`);
    }
    return { nozzles, tankRows, adjustmentRows, invoiceRows, settlements, fuel };
  }

  function summarize(shift) {
    const fuel = {};
    const fuelRow = type => fuel[type] ??= { litres: 0, amount: 0, returns: 0, tankSold: 0, hasTank: false };
    for (const line of shift.nozzles) {
      const row = fuelRow(line.fuelType);
      row.litres += hundredths(line.litres) ?? 0;
      row.amount += line.amount ?? 0;
    }
    for (const entry of shift.adjustments ?? []) if (entry.kind === "return") fuelRow(entry.fuelType).returns += hundredths(entry.litres);
    for (const tank of shift.tanks ?? []) {
      const row = fuelRow(tank.fuelType);
      row.tankSold += hundredths(tank.sold);
      row.hasTank = true;
    }
    for (const row of Object.values(fuel)) row.variance = row.hasTank ? row.tankSold - (row.litres - row.returns) : 0;
    const staff = (shift.settlements ?? []).map(({ id, shiftId, ...row }) => row);
    return {
      id: shift.id, number: shift.number, day: shift.day, label: shift.label, startsAt: shift.startsAt, endsAt: shift.endsAt,
      openedAt: shift.openedAt, closedAt: shift.closedAt, crew: shift.crew,
      litres: sum(Object.values(fuel), row => row.litres), amount: sum(Object.values(fuel), row => row.amount),
      variance: sum(Object.values(fuel), row => row.variance), fuel, staff,
      cash: sum(staff, row => row.cash), mpesa: sum(staff, row => row.mpesa), bank: sum(staff, row => row.bank),
      discount: sum(staff, row => row.discount), returns: sum(staff, row => row.returns), internalUse: sum(staff, row => row.internalUse),
      expenses: sum(staff, row => row.expenses ?? 0),
      invoices: sum(staff, row => row.invoices), charged: sum(staff, row => row.charged),
    };
  }

  async function importedSummaries(db, stationId, from, to) {
    const rows = await db.importedSale.findMany({ where: { stationId, day: { gte: from, lte: to } }, orderBy: [{ day: "desc" }, { label: "asc" }] });
    const days = new Map();
    for (const row of rows) {
      const id = `imported-${row.day}-${row.label}`;
      const entry = days.get(id) ?? { id, imported: true, number: 0, day: row.day, label: row.label, startsAt: null, endsAt: null, openedAt: null, closedAt: null,
        crew: [], fuel: {}, staff: [], litres: 0, amount: 0, variance: 0, cash: 0, mpesa: 0, bank: 0, discount: 0, returns: 0, internalUse: 0, expenses: 0, invoices: 0, charged: 0 };
      if (row.fuelType) {
        const fuel = entry.fuel[row.fuelType] ??= { litres: 0, amount: 0, returns: 0, tankSold: 0, hasTank: false, variance: 0 };
        fuel.litres += hundredths(row.litres);
        fuel.amount += row.amount;
        entry.litres += hundredths(row.litres);
        entry.amount += row.amount;
      }
      entry.cash += row.cash; entry.mpesa += row.mpesa; entry.bank += row.bank; entry.invoices += row.credit; entry.expenses += row.expenses;
      days.set(id, entry);
    }
    return [...days.values()];
  }

  async function closedSummaries(stationId, from, to) {
    const [live, imported] = await Promise.all([closedShifts(stationId, from, to), importedSummaries(prisma, stationId, from, to)]);
    return [...live.map(summarize), ...imported].sort((a, b) => b.day.localeCompare(a.day) || (b.number - a.number));
  }

  const closedInclude = { nozzles: true, tanks: true, settlements: true, adjustments: true };
  const closedShifts = (stationId, from, to) => prisma.stationShift.findMany({
    where: { stationId, closedAt: { not: null }, day: { gte: from, lte: to } }, include: closedInclude,
    orderBy: [{ day: "desc" }, { number: "desc" }],
  });

  async function clientLedger(db, stationId) {
    const [clients, invoices] = await Promise.all([
      db.fleetClient.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
      db.fleetInvoice.findMany({ where: { stationId, voidedAt: null }, orderBy: [{ issuedAt: "asc" }, { id: "asc" }],
        include: { payments: { where: { voidedAt: null } } } }),
    ]);
    return { clients, invoices };
  }

  const issuedDay = date => new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(date);

  router.get(root + "/setup", async (req, res) => {
    const stationId = req.station.id;
    const [pumps, tanks, staff, suppliers, clients, current, shift, last, legacy, unpaid] = await Promise.all([
      prisma.stationPump.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" },
        include: { nozzles: { where: { archivedAt: null }, orderBy: { name: "asc" } } } }),
      prisma.fuelTank.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
      prisma.employee.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" },
        select: { id: true, name: true, module: true, phone: true, staffNo: true, nationalId: true, assignments: { select: { pumpId: true } } } }),
      prisma.fuelSupplier.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
      prisma.fleetClient.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
      prices.current(prisma, stationId),
      openShift(prisma, stationId),
      prisma.stationShift.findFirst({ where: { stationId, closedAt: { not: null } }, orderBy: { number: "desc" },
        select: { id: true, number: true, day: true, label: true, closedAt: true, endsAt: true } }),
      prisma.stationFuelShift.count({ where: { stationId, voidedAt: null, reconciledAt: null } }),
      prisma.fuelPurchase.groupBy({ by: ["supplierId"], where: { stationId, voidedAt: null, paidAt: null }, _sum: { value: true, transportCost: true } }),
    ]);
    const owed = Object.fromEntries(unpaid.map(row => [row.supplierId, { value: row._sum.value ?? 0, transport: row._sum.transportCost ?? 0 }]));
    const settings = await prisma.station.findUnique({ where: { id: stationId }, select: { shiftPlan: true, fixedAssets: true } });
    send(res, {
      pumps, tanks, clients, prices: current, last, legacyOpen: legacy,
      settings: { shifts: shiftPlanOf(settings), fixedAssets: settings?.fixedAssets ?? 0 },
      staff: staff.map(({ assignments, ...person }) => ({ ...person, pumpIds: assignments.map(item => item.pumpId) })),
      suppliers: suppliers.map(item => ({ ...item, owed: owed[item.id]?.value ?? 0, transportOwed: owed[item.id]?.transport ?? 0 })),
      shift: shift ? { ...shift, received: await receivedFor(prisma, shift.id) } : null,
    });
  });

  router.post(root + "/shifts", async (req, res) => {
    const body = req.body;
    const shiftDay = day(body.day, "shift date");
    ensure(shiftDay <= kenyaDay(), "The shift date cannot be in the future.");
    const label = text(String(body.label ?? ""), "Shift name", 40);
    const clock = (value, name) => {
      ensure(typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value), `Enter the ${name} time.`);
      return value;
    };
    const startsAt = new Date(`${shiftDay}T${clock(body.startsAt, "start")}:00+03:00`);
    let endsAt = new Date(`${shiftDay}T${clock(body.endsAt, "end")}:00+03:00`);
    if (endsAt <= startsAt) endsAt = new Date(+endsAt + 86400000);
    const crewInput = Array.isArray(body.crew) ? body.crew.map(record) : [];
    ensure(crewInput.length >= 1 && crewInput.length <= 30, "Choose at least one attendant and their pumps.");
    const employeeIds = crewInput.map(entry => text(String(entry.employeeId ?? ""), "Attendant", 40));
    ensure(new Set(employeeIds).size === employeeIds.length, "Each attendant can appear only once.");
    const pumpOwner = new Map();
    crewInput.forEach((entry, index) => {
      const ids = Array.isArray(entry.pumpIds) ? entry.pumpIds : [];
      ensure(ids.length >= 1, "Every attendant needs at least one pump.");
      for (const id of ids) {
        ensure(typeof id === "string" && id.length <= 40, "Choose pumps from this station.");
        ensure(!pumpOwner.has(id), "A pump can only be with one attendant.");
        pumpOwner.set(id, employeeIds[index]);
      }
    });
    const given = record(body.prices);
    const shift = await stationWrite(req, async (tx, stationId) => {
      ensure(!await openShift(tx, stationId), "A shift is already open. Close it before opening the next one.", 409);
      const legacy = await tx.stationFuelShift.count({ where: { stationId, voidedAt: null, reconciledAt: null } });
      ensure(!legacy, "Older pump shifts are still open. Close them under Fuel setup, Older pump shifts.", 409);
      const people = await tx.employee.findMany({ where: { stationId, archivedAt: null, id: { in: employeeIds } } });
      ensure(people.length === employeeIds.length, "Choose attendants from this station.", 404);
      ensure(people.every(person => person.module === "Fuel"), "Only Fuel staff can be put on a fuel shift.", 409);
      const pumps = await tx.stationPump.findMany({ where: { stationId, archivedAt: null, id: { in: [...pumpOwner.keys()] } },
        include: { nozzles: { where: { archivedAt: null }, orderBy: { name: "asc" } } } });
      ensure(pumps.length === pumpOwner.size, "Choose pumps from this station.", 404);
      const before = await prices.priceMap(tx, stationId);
      const used = [...new Set(pumps.flatMap(pump => pump.nozzles.map(nozzle => nozzle.fuelType)))];
      const shiftPrices = {};
      for (const type of used) {
        const price = filled(given[type]) ? amount(String(given[type]).trim(), `${type} price per litre`) : before[type]?.price;
        ensure(price > 0, `Enter the ${type} price per litre.`);
        shiftPrices[type] = price;
        if (before[type]?.price !== price) await tx.fuelPrice.create({ data: { stationId, fuelType: type, price,
          discount: Math.min(before[type]?.discount ?? 0, price - 1), setBy: req.operator.id, note: "Set when opening a shift" } });
      }
      const nameOf = id => people.find(person => person.id === id).name;
      const lines = [];
      for (const pump of pumps.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
        ensure(pump.nozzles.length, `${pump.name} has no nozzles. Add them under Fuel setup.`, 409);
        for (const nozzle of pump.nozzles) {
          ensure(nozzle.lastMeter != null && nozzle.lastCash != null && nozzle.lastManual != null,
            `Set the starting electronic, cash and manual readings for ${pump.name} ${nozzle.name} under Fuel setup.`, 409);
          const owner = pumpOwner.get(pump.id);
          lines.push({ nozzleId: nozzle.id, pumpId: pump.id, pumpName: pump.name, nozzleName: nozzle.name, fuelType: nozzle.fuelType,
            employeeId: owner, staffName: nameOf(owner), price: shiftPrices[nozzle.fuelType],
            openElectronic: decimal(hundredths(nozzle.lastMeter)), openCash: nozzle.lastCash, openManual: nozzle.lastManual });
        }
      }
      const crew = crewInput.map((entry, index) => ({ employeeId: employeeIds[index], name: nameOf(employeeIds[index]),
        pumpIds: entry.pumpIds, pumpNames: pumps.filter(pump => entry.pumpIds.includes(pump.id)).map(pump => pump.name) }));
      const latest = await tx.stationShift.findFirst({ where: { stationId }, orderBy: { number: "desc" }, select: { number: true } });
      const opened = await tx.stationShift.create({ data: { stationId, number: (latest?.number ?? 0) + 1, day: shiftDay, label, startsAt, endsAt,
        openedBy: req.operator.id, prices: shiftPrices, crew, nozzles: { create: lines } } });
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.fuel-shift.open", subject: opened.id,
        detail: `Shift #${opened.number} opened with ${crew.map(member => member.name).join(", ")}.` } });
      return opened;
    });
    send(res, shift, 201);
  });

  router.post(root + "/shifts/:shiftId/draft", async (req, res) => {
    const sheet = record(req.body.sheet);
    ensure(JSON.stringify(sheet).length <= 300000, "The closing sheet is too large.");
    await stationWrite(req, async (tx, stationId) => {
      const shift = await tx.stationShift.findFirst({ where: { id: req.params.shiftId, stationId, closedAt: null }, select: { id: true } });
      ensure(shift, "This shift is no longer open.", 409);
      await tx.stationShift.update({ where: { id: shift.id }, data: { draft: sheet } });
    });
    send(res, { savedAt: new Date() });
  });

  router.post(root + "/shifts/:shiftId/close", async (req, res) => {
    const sheet = record(req.body.sheet);
    const closed = await stationWrite(req, async (tx, stationId) => {
      const shift = await tx.stationShift.findFirst({ where: { id: req.params.shiftId, stationId, closedAt: null }, include: { nozzles: true } });
      ensure(shift, "This shift is no longer open.", 409);
      const [tanks, clients, received] = await Promise.all([
        tx.fuelTank.findMany({ where: { stationId, archivedAt: null } }),
        tx.fleetClient.findMany({ where: { stationId, archivedAt: null } }),
        receivedFor(tx, shift.id),
      ]);
      const result = evaluate({ shift, tanks, received, clients, sheet });
      for (const row of result.nozzles) {
        await tx.stationShiftNozzle.update({ where: { id: row.line.id }, data: { closeElectronic: decimal(row.electronic),
          closeCash: decimal(row.cash), closeManual: row.manual, litres: decimal(row.sold), amount: row.takings } });
        await tx.pumpNozzle.update({ where: { id: row.line.nozzleId }, data: { lastMeter: decimal(row.electronic),
          lastCash: decimal(row.cash), lastManual: row.manual } });
      }
      for (const row of result.tankRows) {
        await tx.stationShiftTank.create({ data: { shiftId: shift.id, tankId: row.tank.id, tankName: row.tank.name, fuelType: row.tank.fuelType,
          opening: decimal(row.opening), received: decimal(row.received), dipCm: row.dipCm == null ? null : row.dipCm / 10,
          closing: decimal(row.closing), sold: decimal(row.sold) } });
        await tx.fuelTank.update({ where: { id: row.tank.id }, data: { stock: decimal(row.closing) } });
      }
      if (result.settlements.length) await tx.stationShiftSettlement.createMany({ data: result.settlements.map(({ variance, ...row }) => ({ shiftId: shift.id, ...row })) });
      if (result.adjustmentRows.length) await tx.stationShiftAdjustment.createMany({ data: result.adjustmentRows.map(row => ({ shiftId: shift.id, ...row, litres: decimal(row.litres) })) });
      for (const row of result.invoiceRows) {
        const fleetDiscount = Math.round(row.litres * row.client.discount / 100);
        ensure(row.gross > fleetDiscount, `The invoice for ${row.vehicle} must be greater than zero.`);
        await tx.fleetInvoice.create({ data: { stationId, recordedBy: req.operator.id, clientId: row.client.id, stationShiftId: shift.id,
          reference: await nextReference(tx, "fleetInvoice", { stationId }, "INV"), vehicle: row.vehicle, fuelType: row.fuelType,
          litres: decimal(row.litres), gross: row.gross, discount: fleetDiscount, fleetDiscount, total: row.gross - fleetDiscount,
          issuedAt: dayStart(shift.day), description: `Fuel on shift #${shift.number}` } });
      }
      const saved = await tx.stationShift.update({ where: { id: shift.id }, data: { closedAt: new Date(), closedBy: req.operator.id, draft: sheet } });
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.fuel-shift.close", subject: shift.id,
        detail: `Shift #${shift.number} closed and balanced.` } });
      return saved;
    });
    send(res, closed);
  });

  router.get(root + "/shifts", async (req, res) => {
    const { from, to } = period(req.query);
    send(res, { from, to, shifts: await closedSummaries(req.station.id, from, to) });
  });

  router.get(root + "/shifts/:shiftId", async (req, res) => {
    const shift = await prisma.stationShift.findFirst({ where: { id: req.params.shiftId, stationId: req.station.id },
      include: { ...closedInclude, invoices: { where: { voidedAt: null }, include: { client: { select: { name: true } } } } } });
    ensure(shift, "Shift not found.", 404);
    send(res, { ...summarize(shift), nozzles: shift.nozzles, tanks: shift.tanks, adjustments: shift.adjustments, invoices: shift.invoices });
  });

  router.get(root + "/reports", async (req, res) => {
    const stationId = req.station.id;
    const { from, to } = period(req.query);
    const months = previousMonths(to, 12);
    const windowFrom = `${months[0]}-01`;
    const [range, history, invoices, purchases, recoveries, payments] = await Promise.all([
      closedSummaries(stationId, from, to),
      closedSummaries(stationId, windowFrom, monthBounds(to).to),
      prisma.fleetInvoice.findMany({ where: { stationId, voidedAt: null, issuedAt: { gte: dayStart(windowFrom), lt: endOf(monthBounds(to).to) } },
        include: { client: { select: { name: true } } }, orderBy: { issuedAt: "desc" } }),
      prisma.fuelPurchase.findMany({ where: { stationId, voidedAt: null, day: { gte: windowFrom, lte: monthBounds(to).to } },
        include: { supplier: { select: { name: true } }, tank: { select: { name: true } } }, orderBy: [{ day: "desc" }, { createdAt: "desc" }] }),
      prisma.staffRecovery.findMany({ where: { stationId, day: { gte: from, lte: to } } }),
      prisma.fleetPayment.findMany({ where: { stationId, voidedAt: null, paidAt: { gte: dayStart(windowFrom), lt: endOf(monthBounds(to).to) } } }),
    ]);
    const inRange = date => date >= from && date <= to;
    const summaries = history;
    const monthly = months.map(month => {
      const rows = summaries.filter(row => row.day.startsWith(month));
      const fuel = {};
      for (const row of rows) for (const [type, value] of Object.entries(row.fuel)) {
        fuel[type] ??= { litres: 0, amount: 0, variance: 0 };
        fuel[type].litres += value.litres;
        fuel[type].amount += value.amount;
        fuel[type].variance += value.variance;
      }
      return { month, shifts: rows.length, litres: sum(rows, row => row.litres), amount: sum(rows, row => row.amount), fuel,
        variance: sum(rows, row => row.variance), charged: sum(rows, row => row.charged), cash: sum(rows, row => row.cash),
        mpesa: sum(rows, row => row.mpesa), bank: sum(rows, row => row.bank),
        invoiced: sum(invoices.filter(row => issuedDay(row.issuedAt).startsWith(month)), row => row.total),
        collected: sum(payments.filter(row => issuedDay(row.paidAt).startsWith(month)), row => row.amount),
        purchased: sum(purchases.filter(row => row.day.startsWith(month)), row => row.value),
        purchasedLitres: sum(purchases.filter(row => row.day.startsWith(month)), row => hundredths(row.received)) };
    });
    send(res, {
      from, to, shifts: range, months: monthly, recoveries,
      fleet: invoices.filter(row => inRange(issuedDay(row.issuedAt))).map(row => ({ id: row.id, reference: row.reference, day: issuedDay(row.issuedAt),
        client: row.client.name, vehicle: row.vehicle, fuelType: row.fuelType, litres: hundredths(row.litres), total: row.total, gross: row.gross })),
      purchases: purchases.filter(row => inRange(row.day)).map(row => ({ ...row, ordered: hundredths(row.ordered), received: hundredths(row.received),
        supplier: row.supplier.name, tank: row.tank.name })),
    });
  });

  router.get(root + "/clients", async (req, res) => {
    const stationId = req.station.id;
    const { from, to } = period(req.query);
    const { clients, invoices } = await clientLedger(prisma, stationId);
    const end = endOf(to), start = dayStart(from);
    const rows = clients.map(client => {
      const own = invoices.filter(row => row.clientId === client.id);
      const upTo = own.filter(row => row.issuedAt < end);
      const paid = upTo.flatMap(row => row.payments).filter(row => row.paidAt < end);
      const within = own.filter(row => row.issuedAt >= start && row.issuedAt < end);
      const periodPaid = own.flatMap(row => row.payments).filter(row => row.paidAt >= start && row.paidAt < end);
      const open = own.filter(row => row.total > sum(row.payments, item => item.amount));
      const vehicles = plates(client.vehicles).map(reg => {
        const used = within.filter(row => plate(row.vehicle) === plate(reg));
        const ever = own.filter(row => plate(row.vehicle) === plate(reg));
        return { reg, litres: sum(used, row => hundredths(row.litres)), total: sum(used, row => row.total),
          lastDay: ever.length ? issuedDay(ever[ever.length - 1].issuedAt) : null };
      });
      return { ...client, vehicleList: vehicles, litres: sum(within, row => hundredths(row.litres)), invoiced: sum(within, row => row.total),
        paid: sum(periodPaid, row => row.amount), outstanding: sum(upTo, row => row.total) - sum(paid, row => row.amount),
        balance: sum(own, row => row.total) - sum(own.flatMap(row => row.payments), row => row.amount),
        oldestUnpaid: open.length ? issuedDay(open[0].issuedAt) : null };
    });
    send(res, { from, to, clients: rows });
  });

  function clientFields(body) {
    const vehicles = plates(body.vehicles);
    ensure(vehicles.length <= 200, "Enter at most 200 vehicles.");
    for (const reg of vehicles) ensure(/^[A-Z0-9 ]{3,12}$/.test(reg), `${reg} is not a valid registration.`);
    ensure(new Set(vehicles.map(plate)).size === vehicles.length, "A vehicle is listed twice.");
    const email = optional(body.email, "Email");
    ensure(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
    const kraPin = optional(body.kraPin, "KRA PIN", 20);
    ensure(!kraPin || /^[AP]\d{9}[A-Z]$/i.test(kraPin), "A KRA PIN looks like P051234567X.");
    return { name: text(String(body.name ?? ""), "Client name"), contactName: optional(body.contactName, "Contact person", 120),
      phone: optional(body.phone, "Phone", 60), email, kraPin: kraPin?.toUpperCase() ?? null,
      creditLimit: money(body.creditLimit, "credit limit"), discount: money(body.discount, "fuel discount per litre"),
      vehicles: vehicles.join(", ").slice(0, 191) || null };
  }

  async function vehiclesFree(tx, stationId, vehicles, except) {
    const others = await tx.fleetClient.findMany({ where: { stationId, archivedAt: null, id: except ? { not: except } : undefined } });
    for (const reg of plates(vehicles)) {
      const owner = others.find(client => plates(client.vehicles).some(item => plate(item) === plate(reg)));
      ensure(!owner, `${reg} is already registered to ${owner?.name}.`, 409);
    }
  }

  router.post(root + "/clients", async (req, res) => {
    const data = clientFields(req.body);
    send(res, await stationWrite(req, async (tx, stationId) => {
      await vehiclesFree(tx, stationId, data.vehicles);
      const code = filled(req.body.code) ? text(String(req.body.code), "Client code", 40).toUpperCase()
        : await nextReference(tx, "fleetClient", { stationId }, "FC", { field: "code", dated: false });
      ensure(!await tx.fleetClient.findFirst({ where: { stationId, code } }), "This client code is already used.", 409);
      return tx.fleetClient.create({ data: { stationId, code, ...data } });
    }), 201);
  });

  router.post(root + "/clients/:clientId", async (req, res) => {
    const data = clientFields(req.body);
    send(res, await stationWrite(req, async (tx, stationId) => {
      const client = await tx.fleetClient.findFirst({ where: { id: req.params.clientId, stationId, archivedAt: null } });
      ensure(client, "Client not found.", 404);
      await vehiclesFree(tx, stationId, data.vehicles, client.id);
      return tx.fleetClient.update({ where: { id: client.id }, data });
    }));
  });

  router.get(root + "/clients/:clientId/statement", async (req, res) => {
    const stationId = req.station.id;
    const { from, to } = period(req.query);
    const client = await prisma.fleetClient.findFirst({ where: { id: req.params.clientId, stationId } });
    ensure(client, "Client not found.", 404);
    const invoices = await prisma.fleetInvoice.findMany({ where: { stationId, clientId: client.id, voidedAt: null },
      include: { payments: { where: { voidedAt: null } } } });
    const start = dayStart(from), end = endOf(to);
    const events = [
      ...invoices.map(row => ({ at: row.issuedAt, day: issuedDay(row.issuedAt), reference: row.reference,
        details: `${row.vehicle ?? ""} ${row.fuelType ?? ""} ${row.litres ? Number(row.litres).toFixed(2) + " L" : row.description}`.trim(), debit: row.total, credit: 0 })),
      ...invoices.flatMap(row => row.payments.map(payment => ({ at: payment.paidAt, day: issuedDay(payment.paidAt), reference: payment.reference,
        details: `Payment, ${payment.method} (${row.reference})`, debit: 0, credit: payment.amount }))),
    ].sort((a, b) => a.at - b.at || b.debit - a.debit);
    const opening = sum(events.filter(row => row.at < start), row => row.debit - row.credit);
    let balance = opening;
    const lines = events.filter(row => row.at >= start && row.at < end).map(({ at, ...row }) => ({ ...row, balance: balance += row.debit - row.credit }));
    send(res, { client, from, to, opening, lines, closing: balance });
  });

  router.post(root + "/clients/:clientId/payments", async (req, res) => {
    const body = req.body;
    const paidDay = day(body.day, "payment date");
    ensure(paidDay <= kenyaDay(), "The payment date cannot be in the future.");
    ensure(methods.includes(body.method), "Choose how the client paid.");
    const reference = text(String(body.reference ?? ""), "Payment reference", 60).toUpperCase();
    const paid = amount(String(body.amount ?? "").trim(), "payment amount");
    ensure(paid > 0, "Enter the amount paid.");
    const result = await stationWrite(req, async (tx, stationId) => {
      const client = await tx.fleetClient.findFirst({ where: { id: req.params.clientId, stationId, archivedAt: null } });
      ensure(client, "Client not found.", 404);
      ensure(!await tx.fleetPayment.findFirst({ where: { stationId, reference: { startsWith: reference } }, select: { id: true } }),
        "This payment reference is already recorded.", 409);
      const paidAt = dayStart(paidDay);
      const invoices = await tx.fleetInvoice.findMany({ where: { stationId, clientId: client.id, voidedAt: null, issuedAt: { lte: paidAt } },
        include: { payments: { where: { voidedAt: null } } }, orderBy: [{ issuedAt: "asc" }, { id: "asc" }] });
      const open = invoices.map(row => ({ row, due: row.total - sum(row.payments, item => item.amount) })).filter(item => item.due > 0);
      const owed = sum(open, item => item.due);
      ensure(owed > 0, `${client.name} has nothing outstanding on or before this date.`, 409);
      ensure(paid <= owed, `The payment is more than the KES ${shillings(owed)} owed.`);
      let left = paid, part = 0;
      for (const item of open) {
        if (!left) break;
        const share = Math.min(left, item.due);
        part += 1;
        await tx.fleetPayment.create({ data: { stationId, recordedBy: req.operator.id, invoiceId: item.row.id,
          reference: part === 1 ? reference : `${reference}/${part}`, method: body.method, amount: share, paidAt } });
        left -= share;
      }
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.fleet-payment.create", subject: client.id,
        detail: `KES ${shillings(paid)} received from ${client.name} (${reference}).` } });
      return { reference, amount: paid, invoices: part };
    });
    send(res, result, 201);
  });

  router.get(root + "/payments", async (req, res) => {
    const { from, to } = period(req.query);
    const rows = await prisma.fleetPayment.findMany({ where: { stationId: req.station.id, voidedAt: null, paidAt: { gte: dayStart(from), lt: endOf(to) } },
      include: { invoice: { select: { reference: true, client: { select: { id: true, name: true } } } } }, orderBy: [{ paidAt: "desc" }, { reference: "asc" }] });
    send(res, { from, to, payments: rows.map(row => ({ id: row.id, day: issuedDay(row.paidAt), reference: row.reference, method: row.method,
      amount: row.amount, invoice: row.invoice.reference, clientId: row.invoice.client.id, client: row.invoice.client.name })) });
  });

  function supplierFields(body) {
    const kraPin = text(String(body.kraPin ?? ""), "KRA PIN", 20).toUpperCase();
    ensure(/^[AP]\d{9}[A-Z]$/.test(kraPin), "A KRA PIN looks like P051234567X.");
    const transportMode = body.transportMode === "transporter" ? "transporter" : "supplier";
    const email = optional(body.email, "Email");
    ensure(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
    const fuels = (Array.isArray(body.fuels) ? body.fuels : []).filter(type => fuelTypes.includes(type));
    const transporterPin = optional(body.transporterPin, "Transporter KRA PIN", 20)?.toUpperCase() ?? null;
    ensure(!transporterPin || /^[AP]\d{9}[A-Z]$/.test(transporterPin), "The transporter KRA PIN looks like P051234567X.");
    return { name: text(String(body.name ?? ""), "Supplier name"), kraPin, regNo: optional(body.regNo, "Company registration number", 60),
      epraLicence: optional(body.epraLicence, "EPRA licence number", 60), contactName: optional(body.contactName, "Contact person", 120),
      phone: optional(body.phone, "Phone", 40), email, address: optional(body.address, "Address"), fuels: fuels.join(","), transportMode,
      transporterName: transportMode === "transporter" ? text(String(body.transporterName ?? ""), "Transporter name", 120) : null,
      transporterPhone: transportMode === "transporter" ? optional(body.transporterPhone, "Transporter phone", 40) : null,
      transporterPin: transportMode === "transporter" ? transporterPin : null,
      transportRate: transportMode === "transporter" ? money(body.transportRate, "transport rate per litre") : 0 };
  }

  router.post(root + "/suppliers", async (req, res) => {
    const data = supplierFields(req.body);
    send(res, await stationWrite(req, async (tx, stationId) => {
      ensure(!await tx.fuelSupplier.findFirst({ where: { stationId, kraPin: data.kraPin } }), "A supplier with this KRA PIN already exists.", 409);
      return tx.fuelSupplier.create({ data: { stationId, ...data } });
    }), 201);
  });

  router.post(root + "/suppliers/:supplierId", async (req, res) => {
    const data = supplierFields(req.body);
    send(res, await stationWrite(req, async (tx, stationId) => {
      const supplier = await tx.fuelSupplier.findFirst({ where: { id: req.params.supplierId, stationId, archivedAt: null } });
      ensure(supplier, "Supplier not found.", 404);
      ensure(!await tx.fuelSupplier.findFirst({ where: { stationId, kraPin: data.kraPin, id: { not: supplier.id } } }), "Another supplier has this KRA PIN.", 409);
      return tx.fuelSupplier.update({ where: { id: supplier.id }, data });
    }));
  });

  router.get(root + "/purchases", async (req, res) => {
    const { from, to } = period(req.query);
    const rows = await prisma.fuelPurchase.findMany({ where: { stationId: req.station.id, voidedAt: null, day: { gte: from, lte: to } },
      include: { supplier: { select: { name: true } }, tank: { select: { name: true } }, shift: { select: { number: true } } },
      orderBy: [{ day: "desc" }, { createdAt: "desc" }] });
    send(res, { from, to, purchases: rows.map(row => ({ ...row, ordered: hundredths(row.ordered), received: hundredths(row.received),
      supplier: row.supplier.name, tank: row.tank.name, shiftNumber: row.shift?.number ?? null })) });
  });

  router.post(root + "/purchases", async (req, res) => {
    const body = req.body;
    const purchaseDay = day(body.day, "delivery date");
    ensure(purchaseDay <= kenyaDay(), "The delivery date cannot be in the future.");
    const reference = text(String(body.reference ?? ""), "Delivery note or invoice number", 60).toUpperCase();
    const received = litres(body.received, "litres received");
    const ordered = filled(body.ordered) ? litres(body.ordered, "litres ordered") : received;
    ensure(ordered > 0 && received > 0, "Enter the litres ordered and received.");
    ensure(received <= Math.round(ordered * 1.02), "Litres received are more than were ordered.");
    const costPerLitre = amount(String(body.costPerLitre ?? "").trim(), "cost per litre");
    ensure(costPerLitre > 0, "Enter the cost per litre.");
    const transportMode = body.transportMode === "transporter" ? "transporter" : "supplier";
    const saved = await stationWrite(req, async (tx, stationId) => {
      const supplier = await tx.fuelSupplier.findFirst({ where: { id: String(body.supplierId ?? ""), stationId, archivedAt: null } });
      ensure(supplier, "Choose a supplier.", 404);
      const tank = await tx.fuelTank.findFirst({ where: { id: String(body.tankId ?? ""), stationId, archivedAt: null } });
      ensure(tank, "Choose the tank it went into.", 404);
      ensure(!await tx.fuelPurchase.findFirst({ where: { stationId, reference } }), "This delivery note is already recorded.", 409);
      const shift = await openShift(tx, stationId);
      const pending = shift ? (await receivedFor(tx, shift.id))[tank.id] ?? 0 : 0;
      const room = hundredths(tank.capacity) - hundredths(tank.stock) - pending;
      ensure(received <= room, `${tank.name} only has room for ${(Math.max(room, 0) / 100).toLocaleString("en-KE")} L.`, 409);
      const transportCost = transportMode === "transporter" ? money(body.transportCost, "transport cost") : 0;
      const purchase = await tx.fuelPurchase.create({ data: { stationId, supplierId: supplier.id, tankId: tank.id, fuelType: tank.fuelType, reference,
        day: purchaseDay, ordered: decimal(ordered), received: decimal(received), costPerLitre, value: Math.round(ordered * costPerLitre / 100),
        transportMode, transportCost, transporterName: transportMode === "transporter" ? text(String(body.transporterName || supplier.transporterName || ""), "Transporter name", 120) : null,
        truck: optional(body.truck, "Truck and driver", 120), paidAt: body.paid === true ? new Date() : null,
        stationShiftId: shift?.id ?? null, recordedBy: req.operator.id } });
      if (!shift) await tx.fuelTank.update({ where: { id: tank.id }, data: { stock: decimal(hundredths(tank.stock) + received) } });
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.fuel-purchase.create", subject: purchase.id,
        detail: `${reference}: ${decimal(received)} L into ${tank.name}.` } });
      return { ...purchase, shiftNumber: shift?.number ?? null };
    });
    send(res, saved, 201);
  });

  router.post(root + "/purchases/:purchaseId/paid", async (req, res) => {
    send(res, await stationWrite(req, async (tx, stationId) => {
      const purchase = await tx.fuelPurchase.findFirst({ where: { id: req.params.purchaseId, stationId, voidedAt: null } });
      ensure(purchase, "Delivery not found.", 404);
      ensure(!purchase.paidAt, "This delivery is already paid.", 409);
      return tx.fuelPurchase.update({ where: { id: purchase.id }, data: { paidAt: new Date() } });
    }));
  });

  function tankFields(body, partial = false) {
    const data = { name: text(String(body.name ?? ""), "Tank name", 60), capacity: decimal(litres(body.capacity, "tank capacity")) };
    ensure(data.capacity > 0, "Enter the tank capacity.");
    if (!partial) {
      ensure(fuelTypes.includes(body.fuelType), "Choose the fuel in this tank.");
      data.fuelType = body.fuelType;
    }
    if (filled(body.stock)) {
      data.stock = decimal(litres(body.stock, "current stock"));
      ensure(data.stock <= data.capacity, "Current stock cannot be more than the capacity.");
    }
    return data;
  }

  router.post(root + "/settings", async (req, res) => {
    const body = record(req.body);
    const data = {};
    if (body.shifts !== undefined) {
      ensure(Array.isArray(body.shifts) && body.shifts.length >= 1 && body.shifts.length <= 4, "Set between one and four shifts.");
      data.shiftPlan = body.shifts.map(record).map((item, index) => {
        const label = text(String(item.label ?? ""), `Shift ${index + 1} name`, 40);
        const time = (value, name) => {
          ensure(typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value), `Enter the ${name} time for ${label}.`);
          return value;
        };
        const startsAt = time(item.startsAt, "start"), endsAt = time(item.endsAt, "end");
        ensure(startsAt !== endsAt, `${label} starts and ends at the same time.`);
        return { label, startsAt, endsAt };
      });
      ensure(new Set(data.shiftPlan.map(item => item.label.toLowerCase())).size === data.shiftPlan.length, "Each shift needs its own name.");
    }
    if (body.fixedAssets !== undefined) data.fixedAssets = money(body.fixedAssets, "fixed assets value");
    ensure(Object.keys(data).length, "Nothing to save.");
    send(res, await stationWrite(req, async (tx, stationId) => {
      const station = await tx.station.update({ where: { id: stationId }, data, select: { shiftPlan: true, fixedAssets: true } });
      return { shifts: shiftPlanOf(station), fixedAssets: station.fixedAssets };
    }));
  });

  router.post(root + "/tanks", async (req, res) => {
    const data = tankFields(req.body);
    send(res, await stationWrite(req, async (tx, stationId) => {
      ensure(!await openShift(tx, stationId), "Close the open shift before adding a tank.", 409);
      ensure(!await tx.fuelTank.findFirst({ where: { stationId, name: data.name } }), "A tank with this name already exists.", 409);
      return tx.fuelTank.create({ data: { stationId, ...data } });
    }), 201);
  });

  router.post(root + "/tanks/:tankId", async (req, res) => {
    const remove = req.body.remove === true;
    send(res, await stationWrite(req, async (tx, stationId) => {
      const tank = await tx.fuelTank.findFirst({ where: { id: req.params.tankId, stationId, archivedAt: null } });
      ensure(tank, "Tank not found.", 404);
      ensure(!await openShift(tx, stationId), "Close the open shift before changing a tank.", 409);
      if (remove) return tx.fuelTank.update({ where: { id: tank.id }, data: { archivedAt: new Date(), name: `${tank.name} (removed ${tank.id.slice(-4)})` } });
      const data = tankFields(req.body, true);
      ensure(!await tx.fuelTank.findFirst({ where: { stationId, name: data.name, id: { not: tank.id } } }), "A tank with this name already exists.", 409);
      return tx.fuelTank.update({ where: { id: tank.id }, data });
    }));
  });

  router.post(root + "/nozzles/:nozzleId/readings", async (req, res) => {
    const body = req.body;
    const electronic = scaled(String(body.electronic ?? "").trim(), 2, "electronic reading", 99999999999999);
    const cash = scaled(String(body.cash ?? "").trim(), 2, "cash reading", 999999999999999);
    const manual = scaled(String(body.manual ?? "").trim(), 0, "manual reading (whole number)", 2000000000);
    ensure(!filled(body.fuelType) || fuelTypes.includes(body.fuelType), "Choose a fuel type.");
    send(res, await stationWrite(req, async (tx, stationId) => {
      const nozzle = await tx.pumpNozzle.findFirst({ where: { id: req.params.nozzleId, stationId, archivedAt: null } });
      ensure(nozzle, "Nozzle not found.", 404);
      ensure(!await nozzleLocked(tx, stationId, nozzle.pumpId), "This pump is on the open shift. Close the shift first.", 409);
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.nozzle.readings", subject: nozzle.id,
        detail: `Starting readings set to ${decimal(electronic)} / ${decimal(cash)} / ${manual}.` } });
      return tx.pumpNozzle.update({ where: { id: nozzle.id }, data: { lastMeter: decimal(electronic), lastCash: decimal(cash), lastManual: manual,
        ...(filled(body.fuelType) ? { fuelType: body.fuelType } : {}) } });
    }));
  });

  router.get(root + "/staff", async (req, res) => {
    const stationId = req.station.id;
    const { from, to } = period(req.query);
    const [staff, settlements, recoveries] = await Promise.all([
      prisma.employee.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" },
        select: { id: true, name: true, module: true, phone: true, staffNo: true, nationalId: true, assignments: { select: { pumpId: true } } } }),
      prisma.stationShiftSettlement.findMany({ where: { shift: { stationId, closedAt: { not: null } } },
        select: { employeeId: true, expected: true, charged: true, shift: { select: { day: true, number: true, label: true } } } }),
      prisma.staffRecovery.findMany({ where: { stationId } }),
    ]);
    send(res, { from, to, staff: staff.map(({ assignments, ...person }) => {
      const mine = settlements.filter(row => row.employeeId === person.id);
      const inPeriod = mine.filter(row => row.shift.day >= from && row.shift.day <= to);
      const back = recoveries.filter(row => row.employeeId === person.id);
      return { ...person, pumpIds: assignments.map(item => item.pumpId), shifts: inPeriod.length, expected: sum(inPeriod, row => row.expected),
        charged: sum(inPeriod, row => row.charged), shortShifts: inPeriod.filter(row => row.charged > 0).length,
        recovered: sum(back.filter(row => row.day >= from && row.day <= to), row => row.amount),
        owed: sum(mine, row => row.charged) - sum(back, row => row.amount),
        recent: mine.sort((a, b) => b.shift.number - a.shift.number).slice(0, 8).map(row => ({ ...row.shift, expected: row.expected, charged: row.charged })) };
    }) });
  });

  async function staffFields(tx, stationId, body, except) {
    const name = text(String(body.name ?? ""), "Full name");
    const staffNo = optional(body.staffNo, "Staff number", 40)?.toUpperCase() ?? null;
    const nationalId = optional(body.nationalId, "National ID number", 20);
    ensure(!nationalId || /^\d{7,9}$/.test(nationalId), "A national ID number has 7 to 9 digits.");
    const phone = optional(body.phone, "Phone", 60);
    ensure(!phone || /^(?:\+?254|0)[17]\d{8}$/.test(phone.replace(/\s+/g, "")), "Enter a Kenyan phone number like 0712 345 678.");
    const module = filled(body.module) ? String(body.module) : "Fuel";
    ensure(["Fuel", "LPG", "Water", "Auto Services", "Inventory"].includes(module), "Choose the module this person works in.");
    if (staffNo) ensure(!await tx.employee.findFirst({ where: { stationId, staffNo, archivedAt: null, id: except ? { not: except } : undefined } }),
      "Another person has this staff number.", 409);
    if (nationalId) ensure(!await tx.employee.findFirst({ where: { stationId, nationalId, archivedAt: null, id: except ? { not: except } : undefined } }),
      "Another person has this national ID number.", 409);
    const pumpIds = [...new Set(Array.isArray(body.pumpIds) ? body.pumpIds.filter(id => typeof id === "string") : [])];
    const pumps = await tx.stationPump.count({ where: { stationId, archivedAt: null, id: { in: pumpIds } } });
    ensure(pumps === pumpIds.length, "Choose pumps from this station.", 404);
    return { data: { name, staffNo, nationalId, phone, module }, pumpIds: module === "Fuel" ? pumpIds : [] };
  }

  router.post(root + "/staff", async (req, res) => {
    send(res, await stationWrite(req, async (tx, stationId) => {
      const { data, pumpIds } = await staffFields(tx, stationId, req.body);
      return tx.employee.create({ data: { stationId, ...data, assignments: { create: pumpIds.map(pumpId => ({ pumpId })) } } });
    }), 201);
  });

  router.post(root + "/staff/:employeeId", async (req, res) => {
    send(res, await stationWrite(req, async (tx, stationId) => {
      const person = await tx.employee.findFirst({ where: { id: req.params.employeeId, stationId, archivedAt: null } });
      ensure(person, "Staff member not found.", 404);
      const { data, pumpIds } = await staffFields(tx, stationId, req.body, person.id);
      await tx.staffPumpAssignment.deleteMany({ where: { employeeId: person.id } });
      return tx.employee.update({ where: { id: person.id }, data: { ...data, assignments: { create: pumpIds.map(pumpId => ({ pumpId })) } } });
    }));
  });

  router.post(root + "/staff/:employeeId/recoveries", async (req, res) => {
    const recovered = amount(String(req.body.amount ?? "").trim(), "amount recovered");
    ensure(recovered > 0, "Enter the amount recovered.");
    const recoveryDay = filled(req.body.day) ? day(req.body.day) : kenyaDay();
    ensure(recoveryDay <= kenyaDay(), "The date cannot be in the future.");
    send(res, await stationWrite(req, async (tx, stationId) => {
      const person = await tx.employee.findFirst({ where: { id: req.params.employeeId, stationId } });
      ensure(person, "Staff member not found.", 404);
      const charged = await tx.stationShiftSettlement.aggregate({ where: { employeeId: person.id, shift: { stationId, closedAt: { not: null } } }, _sum: { charged: true } });
      const back = await tx.staffRecovery.aggregate({ where: { employeeId: person.id, stationId }, _sum: { amount: true } });
      const owed = (charged._sum.charged ?? 0) - (back._sum.amount ?? 0);
      ensure(recovered <= owed, `${person.name} owes KES ${shillings(Math.max(owed, 0))}.`);
      return tx.staffRecovery.create({ data: { stationId, employeeId: person.id, amount: recovered, day: recoveryDay,
        note: optional(req.body.note, "Note"), recordedBy: req.operator.id } });
    }), 201);
  });

  router.get(root + "/balance", async (req, res) => {
    const stationId = req.station.id;
    const asAt = filled(req.query.to) ? day(req.query.to) : kenyaDay();
    const end = endOf(asAt), month = monthBounds(asAt);
    const current = asAt >= kenyaDay();
    const [station, tanks, lastDips, purchases, invoices, settlements, recoveries, payments, monthShifts, shift] = await Promise.all([
      prisma.station.findUnique({ where: { id: stationId }, select: { fixedAssets: true } }),
      prisma.fuelTank.findMany({ where: { stationId, archivedAt: null } }),
      prisma.stationShiftTank.findMany({ where: { shift: { stationId, closedAt: { not: null }, day: { lte: asAt } } },
        orderBy: { shift: { number: "desc" } }, select: { tankId: true, closing: true } }),
      prisma.fuelPurchase.findMany({ where: { stationId, voidedAt: null, day: { lte: asAt } }, orderBy: [{ day: "desc" }, { createdAt: "desc" }] }),
      prisma.fleetInvoice.findMany({ where: { stationId, voidedAt: null, issuedAt: { lt: end } }, include: { payments: { where: { voidedAt: null, paidAt: { lt: end } } } } }),
      prisma.stationShiftSettlement.aggregate({ where: { shift: { stationId, closedAt: { not: null }, day: { lte: asAt } } }, _sum: { charged: true } }),
      prisma.staffRecovery.aggregate({ where: { stationId, day: { lte: asAt } }, _sum: { amount: true } }),
      prisma.fleetPayment.findMany({ where: { stationId, voidedAt: null, paidAt: { gte: dayStart(month.from), lt: end } } }),
      prisma.stationShiftSettlement.aggregate({ where: { shift: { stationId, closedAt: { not: null }, day: { gte: month.from, lte: asAt } } },
        _sum: { cash: true, mpesa: true, bank: true } }),
      current ? openShift(prisma, stationId) : null,
    ]);
    const importedMonth = await importedSummaries(prisma, stationId, month.from, asAt);
    for (const key of ["cash", "mpesa", "bank"]) monthShifts._sum[key] = (monthShifts._sum[key] ?? 0) + sum(importedMonth, row => row[key]);
    const pending = shift ? await receivedFor(prisma, shift.id) : {};
    const stock = {};
    for (const tank of tanks) {
      const dip = lastDips.find(row => row.tankId === tank.id);
      const litresNow = current ? hundredths(tank.stock) + (pending[tank.id] ?? 0) : dip ? hundredths(dip.closing) : 0;
      stock[tank.fuelType] = (stock[tank.fuelType] ?? 0) + litresNow;
    }
    const fuelStock = Object.entries(stock).map(([fuelType, centilitres]) => {
      const cost = purchases.find(row => row.fuelType === fuelType)?.costPerLitre ?? 0;
      return { fuelType, litres: centilitres, costPerLitre: cost, value: Math.round(centilitres * cost / 100) };
    });
    const unpaid = purchases.filter(row => !row.paidAt || row.paidAt >= end);
    const byMethod = method => sum(payments.filter(row => row.method === method), row => row.amount);
    send(res, {
      asAt, month,
      fuelStock,
      debtors: sum(invoices, row => row.total - sum(row.payments, item => item.amount)),
      staffOwed: (settlements._sum.charged ?? 0) - (recoveries._sum.amount ?? 0),
      collections: { cash: (monthShifts._sum.cash ?? 0) + byMethod("Cash"), mpesa: (monthShifts._sum.mpesa ?? 0) + byMethod("M-Pesa"),
        bank: (monthShifts._sum.bank ?? 0) + byMethod("Bank") + byMethod("Card") },
      supplierPayable: sum(unpaid, row => row.value),
      transportPayable: sum(unpaid, row => row.transportCost),
      fixedAssets: station?.fixedAssets ?? 0,
      paidToSuppliers: sum(purchases.filter(row => row.paidAt && row.paidAt >= dayStart(month.from) && row.paidAt < end), row => row.value + row.transportCost),
    });
  });

  registerFuelImport(router, { prisma, stationWrite, requireCondition: ensure, send, dayStart, root });

  return { nozzleLocked };
}

module.exports = { registerFuelStation, monthBounds };
