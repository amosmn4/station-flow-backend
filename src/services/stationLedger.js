"use strict";

const { parseCsv } = require("./stationCsv");
const { nextReference } = require("./references");
const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(new Date());

const importFields = {
  pumps: ["pump", "nozzle", "day", "opening", "closing"],
  tanks: ["tank", "fuelType", "day", "litres", "opening", "received", "dispensed", "note"],
  clients: ["code", "name", "email", "phone", "vehicles"],
  invoices: ["clientCode", "reference", "shiftId", "vehicle", "description", "gross", "discount", "day"],
  payments: ["invoiceReference", "reference", "method", "amount", "day"],
  closeouts: ["shiftId", "nozzle", "day", "opening", "closing", "litres", "cash", "mpesa", "card", "discount", "note"],
};

const shiftFields = ["day", "cash", "mpesa", "card", "discount", "note"];

function groupCloseouts(rows, requireCondition) {
  const shifts = new Map();
  rows.forEach((row, index) => {
    const key = row.shiftId || `row-${index}`;
    if (!shifts.has(key)) shifts.set(key, { index, rows: [] });
    shifts.get(key).rows.push(row);
  });
  return [...shifts.values()].map(({ index, rows: group }) => {
    if (group.length === 1 && !group[0].nozzle) return { index, row: group[0] };
    const shared = Object.fromEntries(shiftFields.map(field => {
      const values = [...new Set(group.map(row => row[field]).filter(Boolean))];
      requireCondition(values.length <= 1, `CSV record ${index + 1}: rows for one shift have different ${field} values. No rows were saved.`);
      return [field, values[0]];
    }));
    const nozzles = group.map(row => {
      requireCondition(row.nozzle, `CSV record ${index + 1}: name the nozzle on every row of a multi-nozzle shift. No rows were saved.`);
      return { nozzle: row.nozzle, opening: row.opening, closing: row.closing, litres: row.litres };
    });
    return { index, row: { shiftId: group[0].shiftId, ...shared, nozzles } };
  });
}

function registerLedgerRoutes(router, { prisma, stationWrite, requireCondition, text, amount, scaled, dayStart, send, fuelTypes, saveReport, nozzles }) {
  const root = "/stations/:stationId/ledger";
  const optional = (value, label, max) => value ? text(value, label, max) : null;

  function businessDay(value) {
    const day = value || today();
    dayStart(day);
    requireCondition(day <= today(), "The business date cannot be in the future.");
    return day;
  }

  function meters(input) {
    const opening = scaled(input.opening, 3, "opening meter", 99999999999999);
    const closing = scaled(input.closing, 3, "closing meter", 99999999999999);
    requireCondition(closing >= opening, "Closing meter must be at least the opening meter.");
    return { meterOpening: opening / 1000, meterClosing: closing / 1000, millilitres: closing - opening };
  }

  async function pumps(tx, stationId, input, recordedBy) {
    const name = text(input.pump, "Pump name");
    const pump = await tx.stationPump.findFirst({ where: { stationId, name, archivedAt: null } });
    requireCondition(pump, "Pump was not found in this station.", 404);
    const nozzle = await nozzles.readingNozzle(tx, pump, input.nozzle);
    const { meterOpening, meterClosing, millilitres } = meters(input);
    return tx.dailyPumpReading.create({
      data: { stationId, pumpId: pump.id, nozzleId: nozzle.id, day: businessDay(input.day), recordedBy,
        opening: meterOpening, closing: meterClosing, litres: millilitres / 1000 },
    });
  }

  function tankValues(input) {
    requireCondition(fuelTypes.includes(input.fuelType), "Choose a valid fuel type.");
    const measured = scaled(input.litres, 3, "measured fuel level", 1000000000);
    const hasOpening = input.opening !== undefined && input.opening !== "";
    const hasMovements = Boolean(input.received || input.dispensed);
    requireCondition(hasOpening || !hasMovements, "Enter opening tank stock before recording receipts or dispensing.");
    let reconciliation = {};
    if (hasOpening) {
      const opening = scaled(input.opening, 3, "opening stock", 1000000000);
      const received = scaled(input.received || "0", 3, "fuel received", 1000000000);
      const dispensed = scaled(input.dispensed || "0", 3, "fuel dispensed", 1000000000);
      const expected = opening + received - dispensed;
      requireCondition(expected >= 0, "Dispensed fuel exceeds available tank stock.");
      reconciliation = { opening: opening / 1000, received: received / 1000, dispensed: dispensed / 1000,
        expected: expected / 1000, variance: (measured - expected) / 1000 };
    }
    return { fuelType: input.fuelType, litres: measured / 1000, opening: null, received: null, dispensed: null,
      expected: null, variance: null, ...reconciliation, note: optional(input.note, "Reference or note", 190) };
  }

  async function tanks(tx, stationId, input, recordedBy) {
    return tx.fuelTankReading.create({ data: {
      stationId, recordedBy, tank: text(input.tank, "Tank"), day: businessDay(input.day), ...tankValues(input),
    } });
  }

  async function clients(tx, stationId, input) {
    const email = optional(input.email, "Email", 190);
    requireCondition(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid client email.");
    return tx.fleetClient.create({ data: {
      stationId, code: input.code ? text(input.code, "Client code") : await nextReference(tx, "fleetClient", { stationId }, "CL", { field: "code", dated: false }), name: text(input.name, "Client name"), email,
      phone: optional(input.phone, "Phone", 60), vehicles: optional(input.vehicles, "Vehicle registrations", 190),
    } });
  }

  async function invoices(tx, stationId, input, recordedBy) {
    const client = await tx.fleetClient.findFirst({ where: { stationId, archivedAt: null, code: text(input.clientCode, "Client code") } });
    requireCondition(client, "Client code was not found in this station.", 404);
    const shiftId = optional(input.shiftId, "Shift ID");
    if (shiftId) {
      const shift = await tx.stationFuelShift.findFirst({ where: { stationId, id: shiftId, voidedAt: null } });
      requireCondition(shift && !shift.reconciledAt, "Select a station shift that has not been reconciled.", 409);
    }
    const gross = amount(input.gross, "invoice gross amount");
    const discount = amount(input.discount || "0", "invoice discount");
    requireCondition(gross > discount, "The invoice total must be greater than zero.");
    return tx.fleetInvoice.create({ data: {
      stationId, recordedBy, clientId: client.id, shiftId, gross, discount, total: gross - discount,
      reference: input.reference ? text(input.reference, "Invoice number") : await nextReference(tx, "fleetInvoice", { stationId }, "INV"), issuedAt: dayStart(businessDay(input.day)),
      description: text(input.description, "Description"), vehicle: optional(input.vehicle, "Vehicle registration", 60),
    } });
  }

  async function payments(tx, stationId, input, recordedBy) {
    const invoice = await tx.fleetInvoice.findFirst({
      where: { stationId, voidedAt: null, reference: text(input.invoiceReference, "Invoice number") },
    });
    requireCondition(invoice, "Invoice was not found in this station.", 404);
    const { _sum } = await tx.fleetPayment.aggregate({ where: { invoiceId: invoice.id, voidedAt: null }, _sum: { amount: true } });
    const paid = amount(input.amount, "payment amount");
    requireCondition(paid > 0 && paid <= invoice.total - (_sum.amount ?? 0), "Payment must be positive and cannot exceed the invoice balance.");
    requireCondition(["Cash", "M-Pesa", "Card", "Bank"].includes(input.method), "Choose a valid payment method.");
    const paidAt = dayStart(businessDay(input.day));
    requireCondition(paidAt >= invoice.issuedAt, "Payment date cannot precede the invoice date.");
    return tx.fleetPayment.create({ data: {
      stationId, recordedBy, invoiceId: invoice.id,
      reference: input.reference ? text(input.reference, "Payment reference") : await nextReference(tx, "fleetPayment", { stationId }, "RCP"),
      method: input.method, amount: paid, paidAt,
    } });
  }

  async function closeouts(tx, stationId, input, recordedBy) {
    const current = await tx.stationFuelShift.findFirst({ where: { stationId, id: text(input.shiftId, "Shift ID"), voidedAt: null } });
    requireCondition(current, "Shift not found in this station.", 404);
    requireCondition(!current.reconciledAt, "This shift has already been reconciled.", 409);
    const lines = await nozzles.closeLines(tx, current, input);
    const meterMode = [input.opening, input.closing].some(value => value !== undefined && value !== "");
    const { millilitres, meterOpening, meterClosing } = lines ?? (meterMode ? meters(input)
      : { millilitres: scaled(input.litres, 3, "litres dispensed", 100000000), meterOpening: null, meterClosing: null });
    requireCondition(millilitres <= 100000000, "Litres dispensed exceed the supported amount.");
    const expected = lines ? lines.expected : Math.round(millilitres * current.price / 1000);
    requireCondition(expected <= 1000000000, "Expected sales exceed the supported amount.");
    const cash = amount(input.cash || "0", "cash");
    const mpesa = amount(input.mpesa || "0", "M-Pesa");
    const card = amount(input.card || "0", "card");
    const { _sum } = await tx.fleetInvoice.aggregate({ where: { stationId, shiftId: current.id, voidedAt: null },
      _sum: { total: true, discount: true } });
    const credit = _sum.total ?? 0;
    const discount = amount(input.discount || "0", "other discounts") + (_sum.discount ?? 0);
    requireCondition(discount <= expected && credit <= expected - discount,
      "Discounts and linked invoices cannot exceed gross pump sales.");
    const reconciled = expected - discount === cash + mpesa + card + credit;
    const now = new Date();
    const note = current.submittedAt || current.endedAt
      ? text(input.note, "Reason for correction", 300) : optional(input.note, "Note", 300);
    const saleDay = businessDay(input.day || current.saleDay);
    const values = { millilitres, meterOpening, meterClosing, expected, cash, mpesa, card, credit, discount, saleDay };
    const saved = await tx.stationFuelShift.update({
      where: { id: current.id },
      data: { ...values, submittedAt: now, endedAt: reconciled ? (current.endedAt ?? now) : current.endedAt,
        reconciledAt: reconciled ? now : null },
    });
    await tx.stationFuelCloseout.create({ data: { ...values, shiftId: current.id, recordedBy, note, nozzles: lines?.snapshot } });
    if (reconciled && lines) await lines.release();
    if (reconciled && !current.endedAt) {
      const remaining = await tx.stationFuelShift.findFirst({
        where: { stationId, employeeId: current.employeeId, endedAt: null, voidedAt: null },
        orderBy: { openedAt: "asc" }, select: { id: true },
      });
      await tx.stationClock.updateMany({
        where: { stationId, employeeId: current.employeeId, clockOut: null },
        data: remaining ? { fuelShiftId: remaining.id } : { clockOut: now },
      });
    }
    return saved;
  }

  const writers = { pumps, tanks, clients, invoices, payments, closeouts };
  router.post("/stations/:stationId/shifts/:shiftId/close", async (req, res) => {
    const row = await stationWrite(req, (tx, stationId) =>
      closeouts(tx, stationId, { ...req.body, shiftId: req.params.shiftId }, req.operator.id));
    send(res, row);
  });
  router.post(root + "/:kind", async (req, res) => {
    const { kind } = req.params;
    requireCondition(Object.hasOwn(writers, kind), "Choose a valid ledger type.", 404);
    const row = await stationWrite(req, (tx, stationId) => writers[kind](tx, stationId, req.body, req.operator.id));
    send(res, row, 201);
  });
  const readings = { pumps: "dailyPumpReading", tanks: "fuelTankReading" };
  router.post(root + "/:kind/:id/:action", async (req, res) => {
    const { kind, id, action } = req.params;
    requireCondition(Object.hasOwn(readings, kind) && ["edit", "remove"].includes(action), "Unknown reading action.", 404);
    const reason = action === "remove" ? text(req.body.reason, "Reason", 190) : "Reading updated.";
    const row = await stationWrite(req, async (tx, stationId) => {
      const records = tx[readings[kind]];
      const current = await records.findFirst({ where: { id, stationId } });
      requireCondition(current, "Reading not found in this station.", 404);
      const saved = action === "remove" ? await records.delete({ where: { id } })
        : kind === "pumps" ? await records.update({ where: { id }, data: (({ meterOpening, meterClosing, millilitres }) =>
          ({ opening: meterOpening, closing: meterClosing, litres: millilitres / 1000 }))(meters(req.body)) })
        : await records.update({ where: { id }, data: tankValues(req.body) });
      await tx.auditLog.create({ data: { userId: req.operator.id, action: `station.${kind}.${action}`, subject: id, detail: reason } });
      return saved;
    });
    send(res, { id: row.id });
  });
  router.post(root + "/:kind/import", async (req, res) => {
    const { kind } = req.params;
    requireCondition(Object.hasOwn(writers, kind), "Choose a valid CSV template.", 404);
    const rows = parseCsv(req.body.csv, importFields[kind]);
    const records = kind === "closeouts" ? groupCloseouts(rows, requireCondition) : rows.map((row, index) => ({ index, row }));
    const result = await stationWrite(req, async (tx, stationId) => {
      let reconciled = 0;
      for (const { index, row } of records) {
        try {
          const saved = await writers[kind](tx, stationId, row, req.operator.id);
          if (kind === "closeouts" && saved.reconciledAt) reconciled++;
        } catch (error) {
          if (!error.status && error.code !== "P2002") throw error;
          const message = error.code === "P2002" ? "Duplicate reference or reading." : error.message;
          throw Object.assign(new Error(`CSV record ${index + 1}: ${message} No rows were saved.`), { status: 422 });
        }
      }
      return { count: rows.length, reconciled };
    });
    send(res, result, 201);
  });

  async function ledger(req, res, criteria, persist = false) {
    const stationId = req.station.id;
    if (req.query.view === "clients") {
      const clients = await prisma.fleetClient.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } });
      return send(res, { clients });
    }
    const { from, to } = criteria;
    const start = from ? dayStart(from) : undefined;
    const end = to ? new Date(+dayStart(to) + 86400000) : undefined;
    requireCondition(!start || !end || start < end, "End date must be on or after the start date.");
    const bounds = start || end ? { gte: start, lt: end } : undefined;
    const days = start || end ? { gte: from || undefined, lte: to || undefined } : undefined;
    const [clients, invoices, payments, pumps, tanks] = await Promise.all([
      prisma.fleetClient.findMany({ where: { stationId, archivedAt: null }, orderBy: { name: "asc" } }),
      prisma.fleetInvoice.findMany({ where: { stationId, issuedAt: bounds, voidedAt: null }, include: {
        client: { select: { name: true } }, payments: { where: { voidedAt: null }, select: { amount: true } },
      }, orderBy: [{ issuedAt: "desc" }, { id: "desc" }] }),
      prisma.fleetPayment.findMany({ where: { stationId, paidAt: bounds, voidedAt: null }, include: {
        invoice: { select: { reference: true, shiftId: true, client: { select: { name: true } } } },
      }, orderBy: [{ paidAt: "desc" }, { id: "desc" }] }),
      prisma.dailyPumpReading.findMany({ where: { stationId, day: days }, include: {
        pump: { select: { name: true, fuelType: true } }, nozzle: { select: { name: true, fuelType: true } },
      }, orderBy: [{ day: "desc" }, { id: "desc" }] }),
      prisma.fuelTankReading.findMany({ where: { stationId, day: days }, orderBy: [{ day: "desc" }, { id: "desc" }] }),
    ]);
    const snapshot = { clients, invoices: invoices.map(({ payments: applied, ...invoice }) => ({
      ...invoice, balance: invoice.total - applied.reduce((sum, entry) => sum + entry.amount, 0),
    })), payments, pumps, tanks };
    if (persist) {
      requireCondition(from && from === to, "Select one date for the daily collections report.");
      return send(res, await saveReport(req, "collections", { from, to, type: "Daily collections" }, { payments }), 201);
    }
    send(res, snapshot);
  }
  router.get(root, (req, res) => ledger(req, res, req.query));
  router.post("/stations/:stationId/collection-report", (req, res) => ledger(req, res, req.body, true));
}
module.exports = { registerLedgerRoutes };
