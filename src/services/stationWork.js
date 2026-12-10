"use strict";

const catalog = require("./stationWorkCatalog");
const { nextReference } = require("./references");
const prefixes = { suppliers: "SUP", orders: "PO", receipts: "GRN", counts: "CNT", cylinders: "CYL", refills: "RF", exchanges: "EX",
  lpgOrders: "LO", jobs: "JOB", servicePrices: "SVC", quotes: "QT", warranties: "WR", washPackages: "PKG", washQueue: "WSH",
  washBookings: "BK", machines: "EQ", equipmentService: "ES", waterProduction: "PRD", waterPackages: "WPK", deliveries: "DL" };
const lpg = ["cylinders", "refills", "exchanges", "lpgOrders"];
const water = ["waterProduction", "waterPackages", "deliveries"];
const numeric = ["quantity", "whole", "decimal", "money"];
const autoServices = ["jobs", "servicePrices", "quotes", "warranties", "washPackages", "washQueue", "washBookings"];
const workModule = (kind, item) => lpg.includes(kind) ? "LPG" : ["washQueue", "washPackages", "washBookings"].includes(kind) ? "Car Wash"
  : autoServices.includes(kind) ? "Auto Services" : water.includes(kind) ? "Water" : item.module;
const staffModuleFor = kind => lpg.includes(kind) ? "LPG" : autoServices.includes(kind) ? "Auto Services"
  : ["waterProduction", "waterPackages", "deliveries", "machines", "equipmentService"].includes(kind) ? "Water" : "Inventory";

function registerStationWork(router, { prisma, stationWrite, requireCondition: ensure, text, scaled, amount, dayStart, send }) {
  const base = "/stations/:stationId/work-records";

  function specFor(kind) {
    ensure(Object.hasOwn(catalog, kind), "Unknown workflow.", 404);
    return catalog[kind];
  }

  async function stockFor(tx, stationId, id, kind) {
    const modules = lpg.includes(kind) ? ["LPG"] : water.includes(kind) ? ["Water"]
      : kind === "jobs" ? ["Auto Services", "Inventory"] : kind === "washQueue" ? ["Car Wash", "Inventory"] : undefined;
    const item = await tx.stationStock.findFirst({
      where: { id, stationId, archivedAt: null, ...(modules && { module: { in: modules } }) },
    });
    ensure(item, "Choose an active inventory item for this workflow.", 404);
    if (kind === "waterProduction" || kind === "deliveries") {
      ensure(/^(l|litres?|liters?)$/i.test(item.unit.trim()), "Choose a water item stocked in litres.");
    }
    return item;
  }

  async function recordFor(tx, stationId, kind, id) {
    const record = await tx.stationWorkRecord.findFirst({ where: { stationId, kind, id } });
    ensure(record, "Linked record was not found at this station.", 404);
    return record;
  }

  async function fieldsFor(tx, stationId, kind, body) {
    const details = {};
    for (const { key, label, type, optional, options } of specFor(kind).fields) {
      let raw = body[key];
      if (type === "suppliers" && raw === "new") raw = (await newSupplier(tx, stationId, body)).id;
      if (optional && (raw === "" || raw == null)) continue;
      if (numeric.includes(type)) {
        const digits = type === "money" ? 2 : type === "decimal" ? 3 : 0;
        const number = scaled(raw, digits, label);
        ensure(!["quantity", "decimal"].includes(type) || number > 0, `${label} must be greater than zero.`);
        details[key] = number / 10 ** digits;
        continue;
      }
      const value = text(raw, label);
      if (options) ensure(options.includes(value), `Choose a valid ${label}.`);
      if (type === "date") dayStart(value);
      if (type === "datetime-local") {
        ensure(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), "Enter a valid appointment time.");
        dayStart(value.slice(0, 10));
      }
      if (type === "stock") await stockFor(tx, stationId, value, kind);
      if (Object.hasOwn(catalog, type)) await recordFor(tx, stationId, type, value);
      if (type === "staff" || type === "client") {
        const model = type === "staff" ? tx.employee : tx.fleetClient;
        const scope = type === "staff" ? { module: staffModuleFor(kind) } : {};
        ensure(await model.findFirst({ where: { id: value, stationId, archivedAt: null, ...scope } }),
          type === "staff" ? `Choose a staff member who works in ${scope.module}.` : `Choose a valid ${label}.`, 404);
      }
      details[key] = value;
    }
    if (kind === "waterProduction") {
      ensure(details.wasted <= details.produced, "Wasted litres cannot exceed production.");
      details.net = details.produced - details.wasted;
    }
    if (kind === "waterPackages") details.perLitre = Number((details.price / details.litres).toFixed(2));
    if (["servicePrices", "quotes"].includes(kind)) details.total = (amount(details.labour, "labour") + amount(details.parts, "parts")) / 100;
    if (kind === "jobs") {
      details.estimate = (amount(details.estimatedLabour, "estimated labour") + amount(details.estimatedParts, "estimated parts")) / 100;
      if (details.actualLabour != null && details.actualParts != null) {
        details.actual = (amount(details.actualLabour, "actual labour") + amount(details.actualParts, "actual parts")) / 100;
      }
    }
    if (["jobs", "washQueue"].includes(kind)) ensure(Boolean(details.stockId) === Boolean(details.quantity), "Select both an item and quantity to record usage.");
    if (kind === "warranties") ensure(details.expires >= details.date, "Expiry must be on or after the warranty date.");
    if (kind === "deliveries" && details.delivered != null) ensure(details.delivered <= details.loaded, "Delivered litres cannot exceed the load.");
    return details;
  }

  async function newSupplier(tx, stationId, body) {
    const name = text(body.newSupplierName, "New supplier name");
    ensure(!await tx.stationWorkRecord.findFirst({ where: { stationId, kind: "suppliers", details: { path: "$.name", equals: name } } }),
      "A supplier with that name already exists. Select it from the list.", 409);
    const phone = body.newSupplierPhone ? text(body.newSupplierPhone, "Supplier phone", 60) : undefined;
    const reference = await nextReference(tx, "stationWorkRecord", { stationId, kind: "suppliers" }, prefixes.suppliers);
    return tx.stationWorkRecord.create({ data: { stationId, kind: "suppliers", reference, status: "Active", details: { name, ...(phone && { phone }) } } });
  }

  async function move(tx, req, record, id, delta, kind, extra = {}) {
    const { stationId, reference } = record;
    const item = await stockFor(tx, stationId, id, record.kind);
    const quantity = item.quantity + delta;
    ensure(quantity >= 0 && quantity <= 1000000000, `Insufficient stock or invalid balance for ${item.name} (${item.quantity} ${item.unit} on hand).`, 409);
    if (!delta) return;
    await tx.stationStock.update({ where: { id }, data: { quantity } });
    await tx.stationTransaction.create({ data: {
      stationId, stockId: id, workRecordId: record.id, module: workModule(record.kind, item),
      kind: kind || (delta > 0 ? "stock_in" : "stock_out"), quantity: Math.abs(delta),
      description: `${catalog[record.kind].label} · ${reference} · ${item.name}`.slice(0, 191),
      recordedAt: record.details.date ? dayStart(record.details.date) : undefined, recordedBy: req.operator.id, ...extra,
    } });
  }

  async function countSnapshot(tx, stationId, details) {
    const item = await stockFor(tx, stationId, details.stockId, "counts");
    const where = { stationId, stockId: item.id };
    const movements = await tx.stationTransaction.count({ where });
    const voids = await tx.stationTransaction.count({ where: { ...where, voidedAt: { not: null } } });
    return { ...details, previous: item.quantity, variance: details.counted - item.quantity, movements, voids };
  }

  router.get(base, async (req, res) => {
    const where = { stationId: req.station.id };
    const [rows, clients] = await Promise.all([
      prisma.stationWorkRecord.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
      prisma.fleetClient.findMany({ where: { ...where, archivedAt: null }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    send(res, { rows, clients });
  });

  router.post(base + "/:kind", async (req, res) => {
    const { kind } = req.params;
    const spec = specFor(kind);
    const typed = req.body.reference ? text(req.body.reference, kind === "cylinders" ? "Serial number" : "Reference", 80) : null;
    const postNow = req.body.post === "true" && Boolean(spec.nextStatus);
    send(res, await stationWrite(req, async (tx, stationId) => {
      let details = await fieldsFor(tx, stationId, kind, req.body);
      if (kind === "counts") details = await countSnapshot(tx, stationId, details);
      const reference = typed ?? await nextReference(tx, "stationWorkRecord", { stationId, kind }, prefixes[kind]);
      ensure(!await tx.stationWorkRecord.findFirst({ where: { stationId, kind, reference } }), "That reference already exists.", 409);
      const created = await tx.stationWorkRecord.create({ data: { stationId, kind, reference, status: spec.status, details } });
      return postNow ? advance(tx, req, stationId, kind, created.id) : created;
    }), 201);
  });

  router.post(base + "/:kind/:id/edit", async (req, res) => {
    const { kind, id } = req.params;
    const spec = specFor(kind);
    send(res, await stationWrite(req, async (tx, stationId) => {
      const record = await recordFor(tx, stationId, kind, id);
      if (kind === "deliveries" && record.status === "In transit") {
        const delivered = scaled(req.body.delivered, 0, "delivered litres");
        ensure(delivered <= record.details.loaded, "Delivered litres cannot exceed the load.");
        return tx.stationWorkRecord.update({ where: { id }, data: {
          status: "Delivered", details: { ...record.details, delivered, variance: delivered - record.details.loaded },
        } });
      }
      ensure(record.status === spec.status, "This record has already been posted.", 409);
      let details = await fieldsFor(tx, stationId, kind, req.body);
      if (kind === "counts") details = await countSnapshot(tx, stationId, details);
      if (kind === "cylinders" && (record.details.lastExchange || record.details.refillBatch)) {
        for (const key of ["condition", "availability", "stockId", "lastRefill", "lastExchange", "refillBatch"]) {
          if (record.details[key] != null) details[key] = record.details[key];
        }
      }
      return tx.stationWorkRecord.update({ where: { id }, data: { details } });
    }));
  });

  router.post(base + "/:kind/:id/advance", async (req, res) => {
    const { kind, id } = req.params;
    ensure(specFor(kind).nextStatus, "No posting action is available for this record.");
    send(res, await stationWrite(req, (tx, stationId) => advance(tx, req, stationId, kind, id)));
  });

  async function advance(tx, req, stationId, kind, id) {
      const spec = specFor(kind);
      const record = await recordFor(tx, stationId, kind, id);
      ensure(record.status === spec.status, "This record has already been posted.", 409);
      const d = await fieldsFor(tx, stationId, kind, record.details);
      if (kind === "receipts") {
        if (d.orderId) {
          const order = await recordFor(tx, stationId, "orders", d.orderId);
          ensure(order.details.stockId === d.stockId && order.details.supplierId === d.supplierId,
            "The item and supplier must match the purchase order.");
          ensure(["Ordered", "Partially received"].includes(order.status), "Choose an open purchase order.", 409);
          const received = (order.details.received || 0) + d.quantity;
          ensure(received <= order.details.quantity, "This receipt exceeds the remaining purchase order quantity.", 409);
          await tx.stationWorkRecord.update({ where: { id: order.id }, data: {
            status: received === order.details.quantity ? "Received" : "Partially received",
            details: { ...order.details, received },
          } });
        }
        await move(tx, req, record, d.stockId, d.quantity);
      }
      if (kind === "counts") {
        ensure(req.admin, "Only an administrator can approve stock adjustments.", 403);
        const snapshot = await countSnapshot(tx, stationId, d);
        ensure(snapshot.previous === record.details.previous && snapshot.movements === record.details.movements && snapshot.voids === record.details.voids,
          "Stock moved after this count. Recount and save it again before approving.", 409);
        Object.assign(d, snapshot, { approvedBy: req.operator.id });
        await move(tx, req, record, d.stockId, d.variance);
      }
      if (kind === "refills") {
        ensure(d.stockId !== d.emptyStockId, "Choose different items for full and empty cylinders.");
        const serials = d.serials ? d.serials.split(",").map(value => value.trim()).filter(Boolean) : [];
        if (d.serials) ensure(d.emptyStockId && serials.length === d.quantity, "Provide one serial per cylinder and select the empty stock item.");
        const cylinders = await tx.stationWorkRecord.findMany({ where: { stationId, kind: "cylinders", reference: { in: serials } } });
        ensure(cylinders.length === serials.length, "Check that all serials exist and appear only once.");
        for (const cylinder of cylinders) {
          ensure(cylinder.details.stockId === d.emptyStockId && cylinder.details.condition === "Empty" && cylinder.details.availability === "Available",
            `Cylinder ${cylinder.reference} is not available in the selected empty stock.`, 409);
          await tx.stationWorkRecord.update({ where: { id: cylinder.id }, data: { details: { ...cylinder.details,
            condition: "Full", stockId: d.stockId, lastRefill: d.date, refillBatch: record.reference } } });
        }
        if (d.emptyStockId) await move(tx, req, record, d.emptyStockId, -d.quantity);
        await move(tx, req, record, d.stockId, d.quantity);
      }
      if (kind === "exchanges") {
        ensure(d.fullStockId !== d.emptyStockId, "Choose different stock items for full and empty cylinders.");
        const paid = amount(d.cash ?? 0, "cash") + amount(d.mpesa ?? 0, "M-Pesa");
        ensure(paid > 0, "Enter the cash or M-Pesa received for the refill.");
        const staff = d.staffId ? await tx.employee.findFirst({ where: { id: d.staffId, stationId }, select: { id: true, name: true } }) : null;
        if (d.cylinderId || d.returnedCylinderId) {
          ensure(d.cylinderId && d.returnedCylinderId && d.quantity === 1, "Serial tracking needs both serials and a quantity of 1.");
          const full = await recordFor(tx, stationId, "cylinders", d.cylinderId);
          const empty = await recordFor(tx, stationId, "cylinders", d.returnedCylinderId);
          ensure(full.id !== empty.id && full.details.size === empty.details.size && full.details.stockId === d.fullStockId,
            "Select two cylinders of the same size, with the full cylinder in the selected full stock.");
          ensure(full.details.condition === "Full" && full.details.availability === "Available", "The full cylinder is unavailable.", 409);
          ensure(empty.details.condition === "Empty" && empty.details.availability === "Unavailable", "The returned cylinder must be empty and outside station stock.", 409);
          await tx.stationWorkRecord.update({ where: { id: full.id }, data: { details: { ...full.details,
            condition: "Empty", availability: "Unavailable", lastExchange: record.reference } } });
          await tx.stationWorkRecord.update({ where: { id: empty.id }, data: { details: { ...empty.details,
            stockId: d.emptyStockId, availability: "Available", lastExchange: record.reference } } });
        }
        await move(tx, req, record, d.fullStockId, -d.quantity, "sale", { cash: amount(d.cash ?? 0, "cash"), mpesa: amount(d.mpesa ?? 0, "M-Pesa"),
          employeeId: staff?.id, staffName: staff?.name });
        await move(tx, req, record, d.emptyStockId, d.quantity);
      }
      if (kind === "lpgOrders") {
        const gross = d.quantity * amount(d.price, "unit price");
        ensure(gross > 0 && gross <= 1000000000, "Enter a valid invoice total.");
        await move(tx, req, record, d.stockId, -d.quantity);
        const invoice = await tx.fleetInvoice.create({ data: {
          stationId, clientId: d.clientId, reference: `LPG-${record.id}`, description: `LPG order ${record.reference}`,
          gross, total: gross, issuedAt: dayStart(d.date), recordedBy: req.operator.id, workRecordId: record.id,
        } });
        d.invoiceReference = invoice.reference;
      }
      if (kind === "jobs") ensure(d.actual != null, "Enter actual labour and parts costs before completing the job.");
      if (["jobs", "washQueue"].includes(kind)) {
        if (d.stockId) await move(tx, req, record, d.stockId, -d.quantity);
        d.progress = "Completed";
      }
      if (kind === "waterProduction") {
        const machine = await recordFor(tx, stationId, "machines", d.machineId);
        ensure(machine.details.condition === "Operational", "Select an operational machine.");
        await move(tx, req, record, d.stockId, d.net, "production");
      }
      if (kind === "deliveries") {
        delete d.delivered;
        await move(tx, req, record, d.stockId, -d.loaded);
      }
      return tx.stationWorkRecord.update({ where: { id }, data: { status: spec.nextStatus, details: d } });
  }

  router.post(base + "/:kind/:id/cancel", async (req, res) => {
    const { kind, id } = req.params;
    const spec = specFor(kind);
    const reason = text(req.body.reason, "Cancellation reason");
    ensure(spec.nextStatus || kind === "orders", "Cancellation does not apply to this record.");
    send(res, await stationWrite(req, async (tx, stationId) => {
      const record = await recordFor(tx, stationId, kind, id);
      ensure(record.status === spec.status, "Only an unposted record can be cancelled.", 409);
      return tx.stationWorkRecord.update({ where: { id }, data: { status: "Cancelled", details: { ...record.details,
        cancellationReason: reason, cancelledBy: req.operator.id } } });
    }));
  });

  async function catalogueFields(tx, stationId, body) {
    const fields = {};
    for (const key of ["sku", "category", "grade", "packSize"]) {
      if (Object.hasOwn(body, key)) fields[key] = body[key] ? text(body[key], key, 80) : null;
    }
    for (const key of ["costPrice", "sellingPrice"]) {
      if (Object.hasOwn(body, key)) fields[key] = body[key] === "" ? null : amount(body[key], key);
    }
    if (Object.hasOwn(body, "supplierId")) {
      fields.supplierId = body.supplierId === "new" ? (await newSupplier(tx, stationId, body)).id
        : body.supplierId ? (await recordFor(tx, stationId, "suppliers", text(body.supplierId, "Supplier"))).id : null;
    }
    if (Object.hasOwn(body, "reorderLevel")) fields.reorderLevel = scaled(body.reorderLevel || "0", 0, "reorder level");
    return fields;
  }

  router.post("/stations/:stationId/stock/:id/catalogue", async (req, res) => {
    send(res, await stationWrite(req, async (tx, stationId) => {
      const item = await stockFor(tx, stationId, req.params.id, "inventory");
      const data = await catalogueFields(tx, stationId, req.body);
      if (data.sku) ensure(!await tx.stationStock.findFirst({ where: { stationId, sku: data.sku, id: { not: item.id } } }), "This SKU is already in use.", 409);
      const name = text(req.body.name, "Item name");
      const unit = text(req.body.unit, "Stock unit", 30);
      ensure(unit === item.unit || item.quantity === 0, "Stock must be zero before changing the unit.", 409);
      return tx.stationStock.update({ where: { id: item.id }, data: { ...data, name, unit } });
    }));
  });
  return catalogueFields;
}

module.exports = { registerStationWork };
