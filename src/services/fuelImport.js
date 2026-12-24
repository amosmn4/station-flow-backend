"use strict";

const kinds = ["sales", "readings", "deliveries", "clients", "fleet", "payments"];
const fuelNames = {
  petrol: "Petrol", pms: "Petrol", super: "Petrol", unleaded: "Petrol", premium: "Petrol",
  diesel: "Diesel", ago: "Diesel", gasoil: "Diesel",
  kerosene: "Kerosene", ik: "Kerosene", dpk: "Kerosene", paraffin: "Kerosene",
};
const methodNames = { cash: "Cash", mpesa: "M-Pesa", "m-pesa": "M-Pesa", card: "Card", bank: "Bank", cheque: "Bank", eft: "Bank", rtgs: "Bank", transfer: "Bank" };
const kenyaDay = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Nairobi" }).format(new Date());
const blank = value => value === undefined || value === null || String(value).trim() === "";
const clean = value => blank(value) ? "" : String(value).trim();
const key = value => clean(value).toLowerCase().replace(/\s+/g, " ");

function registerFuelImport(router, { prisma, stationWrite, requireCondition: ensure, send, dayStart, root }) {
  const midday = day => new Date(+dayStart(day) + 12 * 3600000);

  function number(value, label, scale) {
    if (blank(value)) return null;
    const parsed = Number(String(value).replace(/^KES/i, "").replace(/[,\s]/g, ""));
    ensure(Number.isFinite(parsed), `${label} "${clean(value)}" is not a number.`);
    ensure(parsed >= 0, `${label} cannot be negative.`);
    return Math.round(parsed * scale);
  }
  const money = (value, label) => number(value, label, 100);
  const litres = (value, label) => number(value, label, 100);

  function date(value, cutoff) {
    const given = clean(value);
    ensure(/^\d{4}-\d{2}-\d{2}$/.test(given), given ? `"${given}" is not a date.` : "The date is missing.");
    const parsed = new Date(`${given}T00:00:00Z`);
    ensure(!Number.isNaN(+parsed) && parsed.toISOString().slice(0, 10) === given, `"${given}" is not a real date.`);
    ensure(given <= kenyaDay(), `${given} is in the future.`);
    ensure(!cutoff || given < cutoff, `${given} is on or after the first live shift (${cutoff}). Live shifts already cover it.`);
    return given;
  }

  function fuel(value, required = true) {
    const words = key(value).split(/[^a-z-]+/).filter(Boolean);
    const name = fuelNames[words.join("")] ?? words.map(word => fuelNames[word]).find(Boolean);
    if (!required && blank(value)) return "";
    ensure(name, blank(value) ? "The fuel is missing." : `"${clean(value)}" is not a fuel this system knows. Use Petrol, Diesel or Kerosene.`);
    return name;
  }

  async function context(db, stationId) {
    const [firstLive, suppliers, tanks, clients, invoices, sales, references] = await Promise.all([
      db.stationShift.findFirst({ where: { stationId }, orderBy: { day: "asc" }, select: { day: true } }),
      db.fuelSupplier.findMany({ where: { stationId, archivedAt: null }, select: { id: true, name: true, kraPin: true, transporterName: true } }),
      db.fuelTank.findMany({ where: { stationId, archivedAt: null }, select: { id: true, name: true, fuelType: true } }),
      db.fleetClient.findMany({ where: { stationId, archivedAt: null }, select: { id: true, name: true, code: true } }),
      db.fleetInvoice.findMany({ where: { stationId, voidedAt: null }, orderBy: [{ issuedAt: "asc" }, { id: "asc" }],
        select: { id: true, clientId: true, total: true, reference: true, payments: { where: { voidedAt: null }, select: { amount: true, reference: true } } } }),
      db.importedSale.findMany({ where: { stationId }, select: { day: true, label: true, fuelType: true } }),
      db.fuelPurchase.findMany({ where: { stationId }, select: { reference: true } }),
    ]);
    const paymentRefs = new Set(invoices.flatMap(row => row.payments.map(item => item.reference.toUpperCase())));
    return {
      cutoff: firstLive?.day ?? null, suppliers, tanks, clients, invoices, paymentRefs,
      sales: new Set(sales.map(row => `${row.day}|${row.label.toLowerCase()}|${row.fuelType}`)),
      purchaseRefs: new Set(references.map(row => row.reference.toUpperCase())),
      invoiceRefs: new Set(invoices.map(row => row.reference.toUpperCase())),
    };
  }

  const findClient = (ctx, value) => {
    const wanted = key(value);
    ensure(wanted, "The client is missing.");
    const found = ctx.clients.filter(row => key(row.name) === wanted || key(row.code) === wanted);
    ensure(found.length, `No fleet client called "${clean(value)}". Import or add the client first.`);
    ensure(found.length === 1, `More than one client matches "${clean(value)}". Use the client code.`);
    return found[0];
  };

  const normalizers = {
    sales(row, ctx, seen) {
      const day = date(row.day, ctx.cutoff);
      const label = clean(row.label) || "Whole day";
      ensure(label.length <= 40, "The shift name is longer than 40 characters.");
      const fuelType = fuel(row.fuelType, false);
      const litresSold = litres(row.litres, "Litres") ?? 0;
      let amount = money(row.amount, "Amount");
      const price = money(row.price, "Price");
      if (amount == null && price != null) amount = Math.round(litresSold * price / 100);
      const extra = { cash: money(row.cash, "Cash") ?? 0, mpesa: money(row.mpesa, "M-Pesa") ?? 0, bank: money(row.bank, "Bank") ?? 0,
        credit: money(row.credit, "Fleet credit") ?? 0, expenses: money(row.expenses, "Expenses") ?? 0 };
      if (fuelType) ensure(amount != null, "The sales amount is missing. Map an amount or a price column.");
      else ensure(Object.values(extra).some(Boolean), "This row has no fuel and no money in it.");
      const id = `${day}|${label.toLowerCase()}|${fuelType}`;
      ensure(!ctx.sales.has(id), `${fuelType || "Money"} for ${day}, ${label} was already imported.`);
      ensure(!seen.has(id), `${fuelType || "Money"} for ${day}, ${label} appears twice in this file.`);
      seen.add(id);
      return { day, label, fuelType, litres: litresSold, amount: amount ?? 0, ...extra };
    },
    readings(row, ctx, seen) {
      const day = date(row.day, ctx.cutoff);
      const nozzle = clean(row.nozzle).toUpperCase();
      ensure(nozzle, "The nozzle is missing.");
      ensure(nozzle.length <= 40, "The nozzle name is longer than 40 characters.");
      const fuelType = fuel(row.fuelType);
      const pair = (open, close, label, read, required) => {
        const start = read(open, `${label} opening`), end = read(close, `${label} closing`);
        if (start == null && end == null && !required) return null;
        ensure(start != null, `The ${label.toLowerCase()} opening reading is missing.`);
        ensure(end != null, `The ${label.toLowerCase()} closing reading is missing.`);
        ensure(end >= start, `The ${label.toLowerCase()} closing reading is below the opening reading.`);
        return end - start;
      };
      const sold = pair(row.electronicOpening, row.electronicClosing, "Electronic", litres, true);
      const amount = pair(row.cashOpening, row.cashClosing, "Cash", money, true);
      const manual = pair(row.manualOpening, row.manualClosing, "Manual", litres, false);
      ensure(!ctx.sales.has(`${day}|whole day|${fuelType}`), `${fuelType} sales for ${day} were already imported.`);
      ensure(!seen.has(`${day}|${nozzle}`), `${nozzle} on ${day} appears twice in this file.`);
      seen.add(`${day}|${nozzle}`);
      return { day, nozzle, fuelType, litres: sold, amount, manual };
    },
    deliveries(row, ctx, seen) {
      const day = date(row.day, ctx.cutoff);
      const reference = clean(row.reference).toUpperCase();
      ensure(reference, "The delivery note or invoice number is missing.");
      ensure(reference.length <= 60, "The delivery note number is longer than 60 characters.");
      ensure(!ctx.purchaseRefs.has(reference), `Delivery ${reference} is already recorded.`);
      ensure(!seen.has(reference), `Delivery ${reference} appears twice in this file.`);
      seen.add(reference);
      const wanted = key(row.supplier);
      ensure(wanted, "The supplier is missing.");
      const supplier = ctx.suppliers.find(item => key(item.name) === wanted || key(item.kraPin) === wanted);
      ensure(supplier, `No supplier called "${clean(row.supplier)}". Add the supplier under Purchases first.`);
      const fuelType = fuel(row.fuelType, false);
      const byName = clean(row.tank) ? ctx.tanks.find(item => key(item.name) === key(row.tank)) : null;
      ensure(!clean(row.tank) || byName, `No tank called "${clean(row.tank)}".`);
      const options = byName ? [byName] : ctx.tanks.filter(item => item.fuelType === fuelType);
      ensure(byName || fuelType, "Give the tank or the fuel.");
      ensure(options.length, `There is no ${fuelType} tank. Add one under Setup first.`);
      ensure(options.length === 1, `There are several ${fuelType} tanks. Add a tank column.`);
      const tank = options[0];
      const received = litres(row.litres, "Litres received");
      ensure(received > 0, "Litres received is missing.");
      const ordered = litres(row.ordered, "Litres ordered") ?? received;
      let costPerLitre = money(row.costPerLitre, "Cost per litre");
      const value = money(row.value, "Value");
      if (costPerLitre == null && value != null) costPerLitre = Math.round(value * 100 / ordered);
      ensure(costPerLitre > 0, "The cost per litre is missing. Map a cost per litre or a value column.");
      const transportCost = money(row.transportCost, "Transport cost") ?? 0;
      return { day, reference, supplierId: supplier.id, tankId: tank.id, fuelType: tank.fuelType, ordered, received, costPerLitre,
        value: value ?? Math.round(ordered * costPerLitre / 100), transportCost, transporterName: transportCost ? clean(row.transporter) || supplier.transporterName || "Transporter" : null,
        paid: !/^(no|n|unpaid|false|0)$/i.test(clean(row.paid)) };
    },
    clients(row, ctx, seen) {
      const name = clean(row.name);
      ensure(name, "The client name is missing.");
      ensure(name.length <= 120, "The client name is longer than 120 characters.");
      ensure(!ctx.clients.some(item => key(item.name) === key(name)), `${name} is already a fleet client.`);
      ensure(!seen.has(key(name)), `${name} appears twice in this file.`);
      seen.add(key(name));
      const kraPin = clean(row.kraPin).toUpperCase() || null;
      ensure(!kraPin || /^[AP]\d{9}[A-Z]$/.test(kraPin), `KRA PIN "${kraPin}" should look like P051234567X.`);
      return { name, kraPin, phone: clean(row.phone).slice(0, 60) || null, contactName: clean(row.contactName).slice(0, 120) || null,
        vehicles: clean(row.vehicles).slice(0, 190) || null, creditLimit: money(row.creditLimit, "Credit limit") ?? 0, opening: money(row.opening, "Opening balance") ?? 0 };
    },
    fleet(row, ctx, seen) {
      const day = date(row.day, ctx.cutoff);
      const client = findClient(ctx, row.client);
      const fuelType = fuel(row.fuelType);
      const litresSold = litres(row.litres, "Litres") ?? 0;
      const amount = money(row.amount, "Amount");
      ensure(amount > 0, "The amount is missing.");
      const reference = clean(row.reference).toUpperCase() || null;
      if (reference) {
        ensure(reference.length <= 60, "The invoice number is longer than 60 characters.");
        ensure(!ctx.invoiceRefs.has(reference), `Invoice ${reference} is already recorded.`);
        ensure(!seen.has(reference), `Invoice ${reference} appears twice in this file.`);
        seen.add(reference);
      }
      return { day, clientId: client.id, client: client.name, vehicle: clean(row.vehicle).toUpperCase().slice(0, 40) || null, fuelType, litres: litresSold, amount, reference };
    },
    payments(row, ctx, seen) {
      const day = date(row.day, ctx.cutoff);
      const client = findClient(ctx, row.client);
      const amount = money(row.amount, "Amount");
      ensure(amount > 0, "The amount is missing.");
      const method = blank(row.method) ? "Bank" : methodNames[key(row.method).replace(/\s/g, "")];
      ensure(method, `"${clean(row.method)}" is not a payment method. Use Cash, M-Pesa, Card or Bank.`);
      const reference = clean(row.reference).toUpperCase() || null;
      if (reference) {
        ensure(reference.length <= 50, "The payment reference is longer than 50 characters.");
        ensure(!ctx.paymentRefs.has(reference), `Payment ${reference} is already recorded.`);
        ensure(!seen.has(reference), `Payment ${reference} appears twice in this file.`);
        seen.add(reference);
      }
      const due = ctx.owing.get(client.id) ?? 0;
      ensure(amount <= due, `${client.name} owes KES ${(due / 100).toFixed(2)}, less than this payment. Import their invoices or opening balance first.`);
      ctx.owing.set(client.id, due - amount);
      return { day, clientId: client.id, client: client.name, amount, method, reference };
    },
  };

  async function validate(db, stationId, kind, input) {
    ensure(kinds.includes(kind), "Choose what you are importing.");
    ensure(Array.isArray(input) && input.length, "The file has no rows to import.");
    ensure(input.length <= 5000, "Import at most 5,000 rows at a time.");
    const ctx = await context(db, stationId);
    ctx.owing = new Map();
    for (const invoice of ctx.invoices) ctx.owing.set(invoice.clientId, (ctx.owing.get(invoice.clientId) ?? 0) + invoice.total - invoice.payments.reduce((t, item) => t + item.amount, 0));
    const seen = new Set();
    const rows = [], problems = [];
    input.forEach((raw, index) => {
      const row = raw && typeof raw === "object" ? raw : {};
      try {
        rows.push({ ...normalizers[kind](row, ctx, seen), sheet: clean(row.sheet), line: row.line ?? index + 1 });
      } catch (error) {
        problems.push({ index, sheet: clean(row.sheet), line: row.line ?? index + 1, message: error.message });
      }
    });
    return { rows, problems, cutoff: ctx.cutoff };
  }

  router.post(root + "/import/check", async (req, res) => {
    const result = await validate(prisma, req.station.id, req.body.kind, req.body.rows);
    send(res, { ok: result.rows.length, problems: result.problems, cutoff: result.cutoff });
  });

  router.post(root + "/import", async (req, res) => {
    const kind = req.body.kind;
    const fileName = clean(req.body.fileName).slice(0, 190) || "upload";
    const openingDay = /^\d{4}-\d{2}-\d{2}$/.test(clean(req.body.openingDay)) ? clean(req.body.openingDay) : `${kenyaDay().slice(0, 4)}-01-01`;
    const saved = await stationWrite(req, async (tx, stationId) => {
      const { rows, problems } = await validate(tx, stationId, kind, req.body.rows);
      ensure(!problems.length, `${problems.length} row${problems.length === 1 ? " has" : "s have"} problems. Check the file again and fix or skip them.`);
      const batch = await tx.importBatch.create({ data: { stationId, kind, fileName, rows: rows.length, createdBy: req.operator.id } });
      const auto = (prefix, number) => `${prefix}-${batch.id.slice(-6).toUpperCase()}-${String(number).padStart(4, "0")}`;
      if (kind === "sales") {
        await tx.importedSale.createMany({ data: rows.map(row => ({ stationId, batchId: batch.id, day: row.day, label: row.label, fuelType: row.fuelType,
          litres: row.litres / 100, amount: row.amount, cash: row.cash, mpesa: row.mpesa, bank: row.bank, credit: row.credit, expenses: row.expenses })) });
      }
      if (kind === "readings") {
        const days = new Map();
        for (const row of rows) {
          const id = `${row.day}|${row.fuelType}`;
          const total = days.get(id) ?? { day: row.day, fuelType: row.fuelType, litres: 0, amount: 0 };
          total.litres += row.litres;
          total.amount += row.amount;
          days.set(id, total);
        }
        await tx.importedSale.createMany({ data: [...days.values()].map(row => ({ stationId, batchId: batch.id, day: row.day, label: "Whole day", fuelType: row.fuelType,
          litres: row.litres / 100, amount: row.amount, cash: 0, mpesa: 0, bank: 0, credit: 0, expenses: 0 })) });
      }
      if (kind === "deliveries") {
        await tx.fuelPurchase.createMany({ data: rows.map(row => ({ stationId, importBatchId: batch.id, supplierId: row.supplierId, tankId: row.tankId,
          fuelType: row.fuelType, reference: row.reference, day: row.day, ordered: row.ordered / 100, received: row.received / 100, costPerLitre: row.costPerLitre,
          value: row.value, transportMode: row.transportCost ? "transporter" : "supplier", transporterName: row.transporterName, transportCost: row.transportCost,
          paidAt: row.paid ? midday(row.day) : null, recordedBy: req.operator.id })) });
      }
      if (kind === "clients") {
        const taken = await tx.fleetClient.count({ where: { stationId } });
        let number = taken;
        for (const row of rows) {
          let code;
          do { number += 1; code = `FC-${String(number).padStart(4, "0")}`; } while (await tx.fleetClient.findFirst({ where: { stationId, code }, select: { id: true } }));
          const client = await tx.fleetClient.create({ data: { stationId, importBatchId: batch.id, code, name: row.name, kraPin: row.kraPin, phone: row.phone,
            contactName: row.contactName, vehicles: row.vehicles, creditLimit: row.creditLimit } });
          if (row.opening) await tx.fleetInvoice.create({ data: { stationId, importBatchId: batch.id, clientId: client.id, reference: `OB-${code}`,
            description: `Opening balance at ${openingDay}`, gross: row.opening, total: row.opening, issuedAt: dayStart(openingDay), recordedBy: req.operator.id } });
        }
      }
      if (kind === "fleet") {
        await tx.fleetInvoice.createMany({ data: rows.map((row, index) => ({ stationId, importBatchId: batch.id, clientId: row.clientId,
          reference: row.reference ?? auto("IMP", index + 1), vehicle: row.vehicle, fuelType: row.fuelType, litres: row.litres / 100,
          description: `${row.fuelType} ${(row.litres / 100).toFixed(2)} L`, gross: row.amount, total: row.amount, issuedAt: midday(row.day), recordedBy: req.operator.id })) });
      }
      if (kind === "payments") {
        const invoices = await tx.fleetInvoice.findMany({ where: { stationId, voidedAt: null, clientId: { in: [...new Set(rows.map(row => row.clientId))] } },
          orderBy: [{ issuedAt: "asc" }, { id: "asc" }], select: { id: true, clientId: true, total: true, payments: { where: { voidedAt: null }, select: { amount: true } } } });
        const due = new Map(invoices.map(row => [row.id, row.total - row.payments.reduce((t, item) => t + item.amount, 0)]));
        for (const [index, row] of rows.entries()) {
          const reference = row.reference ?? auto("PAY", index + 1);
          let left = row.amount, part = 0;
          for (const invoice of invoices.filter(item => item.clientId === row.clientId)) {
            if (!left) break;
            const share = Math.min(left, due.get(invoice.id));
            if (!share) continue;
            part += 1;
            await tx.fleetPayment.create({ data: { stationId, importBatchId: batch.id, invoiceId: invoice.id, reference: part === 1 ? reference : `${reference}/${part}`,
              method: row.method, amount: share, paidAt: midday(row.day), recordedBy: req.operator.id } });
            due.set(invoice.id, due.get(invoice.id) - share);
            left -= share;
          }
        }
      }
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.import.create", subject: batch.id,
        detail: `Imported ${rows.length} ${kind} rows from ${fileName}.` } });
      return batch;
    });
    send(res, saved, 201);
  });

  router.get(root + "/imports", async (req, res) => {
    const batches = await prisma.importBatch.findMany({ where: { stationId: req.station.id }, orderBy: { createdAt: "desc" }, take: 100 });
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set(batches.map(row => row.createdBy))] } }, select: { id: true, name: true } });
    const cutoff = await prisma.stationShift.findFirst({ where: { stationId: req.station.id }, orderBy: { day: "asc" }, select: { day: true } });
    send(res, { cutoff: cutoff?.day ?? null, batches: batches.map(row => ({ ...row, by: users.find(user => user.id === row.createdBy)?.name ?? "" })) });
  });

  router.post(root + "/imports/:batchId/undo", async (req, res) => {
    send(res, await stationWrite(req, async (tx, stationId) => {
      const batch = await tx.importBatch.findFirst({ where: { id: req.params.batchId, stationId } });
      ensure(batch, "Import not found.", 404);
      ensure(!batch.undoneAt, "This import was already undone.", 409);
      const id = batch.id;
      if (batch.kind === "fleet" || batch.kind === "clients") {
        const paid = await tx.fleetPayment.count({ where: { invoice: { importBatchId: id }, OR: [{ importBatchId: null }, { importBatchId: { not: id } }] } });
        ensure(!paid, "Payments have been recorded against these invoices. Undo or void those payments first.", 409);
      }
      if (batch.kind === "clients") {
        const used = await tx.fleetInvoice.count({ where: { client: { importBatchId: id }, OR: [{ importBatchId: null }, { importBatchId: { not: id } }] } });
        ensure(!used, "Some of these clients have invoices from shifts or other imports. Undo those first.", 409);
      }
      await tx.fleetPayment.deleteMany({ where: { importBatchId: id } });
      await tx.fleetInvoice.deleteMany({ where: { importBatchId: id } });
      await tx.fleetClient.deleteMany({ where: { importBatchId: id } });
      await tx.fuelPurchase.deleteMany({ where: { importBatchId: id } });
      await tx.importedSale.deleteMany({ where: { batchId: id } });
      await tx.auditLog.create({ data: { userId: req.operator.id, action: "station.import.undo", subject: id, detail: `Undid the import of ${batch.fileName}.` } });
      return tx.importBatch.update({ where: { id }, data: { undoneAt: new Date() } });
    }));
  });
}

module.exports = { registerFuelImport };
