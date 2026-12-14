"use strict";

const removedDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Nairobi" });

async function releasedName(records, row, scope, now) {
  const label = `${row.name} (removed ${removedDay.format(now)})`;
  const taken = await records.findFirst({ where: { ...scope, name: label }, select: { id: true } });
  return taken ? `${label.slice(0, -1)}, #${row.id.slice(-4)})` : label;
}

function registerMaintenance(router, { stationWrite, requireCondition: ensure, text, send, staffModules, nozzles }) {
  const prefix = "/stations/:stationId/maintain";
  const adminTypes = ["station", "manager"];
  const model = { station: "station", manager: "user", staff: "employee", pump: "stationPump", nozzle: "pumpNozzle", stock: "stationStock", client: "fleetClient",
    shift: "stationFuelShift", transaction: "stationTransaction", invoice: "fleetInvoice", payment: "fleetPayment" };
  const editable = ["station", "manager", "staff", "pump", "nozzle", "stock", "client"];
  const financial = ["shift", "transaction", "invoice", "payment"];
  router.post(prefix + "/:kind/:id/:action", async (req, res) => {
    const { kind, id, action } = req.params;
    const body = req.body;
    ensure(Object.hasOwn(model, kind) && ["edit", "remove", "void"].includes(action), "Unknown record action.", 404);
    ensure(action === "void" ? financial.includes(kind) : editable.includes(kind), "That action does not apply to this record.");
    ensure(!adminTypes.includes(kind) || req.admin, "Administrator access required.", 403);
    const reason = action === "edit" ? "Record details updated." : text(body.reason, "Reason", 190);
    await stationWrite(req, async (tx, stationId) => {
      const records = tx[model[kind]];
      const where = kind === "station" ? { id: stationId, archivedAt: null } : kind === "manager"
        ? { id, homeLocation: stationId, activeRole: "Manager", status: { not: "Inactive" } }
        : { id, stationId, ...(financial.includes(kind) ? { voidedAt: null } : { archivedAt: null }) };
      const row = await records.findFirst({ where });
      ensure(row && row.id === id, "Record not found in this station.", 404);
      const now = new Date();
      if (action === "edit") {
        const data = { name: text(body.name, "Name") };
        if (kind === "station") data.city = body.city ? text(body.city, "Town") : null;
        if (kind === "manager") {
          const email = text(body.email, "Email", 190).toLowerCase();
          ensure(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
          data.email = email;
          if (row.email !== email) {
            data.passwordVersion = { increment: 1 };
            await tx.refreshToken.updateMany({ where: { userId: id }, data: { revoked: true } });
          }
        }
        if (kind === "nozzle") {
          Object.assign(data, nozzles.nozzleFields({ ...body, name: data.name }));
          const changed = data.fuelType !== row.fuelType || (data.lastMeter !== undefined && Number(data.lastMeter) !== Number(row.lastMeter));
          ensure(!changed || !await nozzles.pumpHasActiveShift(tx, stationId, row.pumpId),
            "Reconcile this pump's shift before changing the nozzle's fuel type or meter.", 409);
        }
        if (kind === "stock") {
          const unit = text(body.unit, "Unit", 30);
          ensure(unit === row.unit || row.quantity === 0, "Empty or transfer the stock before changing its unit.", 409);
          data.unit = unit;
        }
        if (kind === "staff") {
          if (body.module !== undefined) {
            ensure(staffModules.includes(body.module), "Choose the module this staff member works in.");
            if (body.module !== row.module && row.module === "Fuel") {
              const open = await tx.stationFuelShift.count({ where: { stationId, employeeId: id, voidedAt: null, reconciledAt: null } });
              ensure(!open, "Reconcile this staff member's fuel shift before moving them to another module.", 409);
              await tx.staffPumpAssignment.deleteMany({ where: { employeeId: id } });
            }
            data.module = body.module;
          }
          if (body.phone !== undefined) data.phone = body.phone ? text(body.phone, "Phone", 60) : null;
        }
        if (kind === "client") for (const key of ["email", "phone", "vehicles"]) data[key] = body[key] ? text(body[key], key, 190) : null;
        await records.update({ where: { id }, data });
        if (kind === "nozzle") await nozzles.syncPumpFuel(tx, row.pumpId);
      }
      if (action === "remove") {
        if (["staff", "pump", "station"].includes(kind)) {
          const scope = kind === "staff" ? { employeeId: id } : kind === "pump" ? { pumpId: id } : {};
          const active = await tx.stationFuelShift.count({ where: { stationId, ...scope, voidedAt: null, reconciledAt: null } });
          ensure(!active, "Reconcile active shifts before removing this record.", 409);
          if (kind !== "pump") {
            const clocks = await tx.stationClock.count({ where: { stationId, ...scope, clockOut: null } });
            ensure(!clocks, "Clock out staff before removing this record.", 409);
          }
        }
        if (kind === "station") {
          const balances = await tx.fleetInvoice.findMany({ where: { stationId, voidedAt: null }, select: {
            total: true, payments: { where: { voidedAt: null }, select: { amount: true } },
          } });
          ensure(balances.every(invoice => invoice.payments.reduce((sum, payment) => sum + payment.amount, 0) === invoice.total),
            "Settle outstanding customer invoices before removing the station.", 409);
        }
        if (kind === "client") {
          const balances = await tx.fleetInvoice.findMany({ where: { stationId, clientId: id, voidedAt: null }, select: {
            total: true, payments: { where: { voidedAt: null }, select: { amount: true } },
          } });
          ensure(balances.every(invoice => invoice.payments.reduce((sum, payment) => sum + payment.amount, 0) === invoice.total),
            "Settle the client’s outstanding invoices before removing them.", 409);
        }
        if (kind === "nozzle") ensure(!await nozzles.pumpHasActiveShift(tx, stationId, row.pumpId),
          "Reconcile this pump's shift before removing a nozzle.", 409);
        if (kind === "pump") await tx.pumpNozzle.updateMany({ where: { pumpId: id, archivedAt: null }, data: { archivedAt: now } });
        if (kind === "stock") ensure(row.quantity === 0, "Stock must be zero before removing the item.", 409);
        if (kind === "manager" || kind === "station") {
          const managers = kind === "manager" ? [{ id }] : await tx.user.findMany({
            where: { homeLocation: stationId, activeRole: "Manager" }, select: { id: true },
          });
          const userIds = managers.map(manager => manager.id);
          await tx.user.updateMany({ where: { id: { in: userIds } },
            data: { status: "Inactive", passwordVersion: { increment: 1 }, inviteToken: null, inviteTokenExpiry: null } });
          await tx.refreshToken.updateMany({ where: { userId: { in: userIds } }, data: { revoked: true } });
        }
        if (kind === "staff" || kind === "pump") await tx.staffPumpAssignment.deleteMany({
          where: kind === "staff" ? { employeeId: id } : { pumpId: id },
        });
        const scope = kind === "pump" ? { stationId } : { pumpId: row.pumpId };
        const name = ["pump", "nozzle"].includes(kind) ? { name: await releasedName(records, row, scope, now) } : {};
        if (kind !== "manager") await records.update({ where: { id }, data: { archivedAt: now, ...name } });
        if (kind === "nozzle") await nozzles.syncPumpFuel(tx, row.pumpId);
      }
      if (action === "void") {
        ensure(!row.workRecordId, "This posting is linked to a module workflow and must stay with its source record.", 409);
        if (kind === "shift") {
          ensure(!row.submittedAt && !row.endedAt && !row.reconciledAt,
            "A shift with a recorded closeout cannot be voided here.", 409);
          const invoices = await tx.fleetInvoice.count({ where: { shiftId: id, voidedAt: null } });
          ensure(!invoices, "Void linked invoices before voiding the shift.", 409);
          const other = await tx.stationFuelShift.findFirst({ where: {
            stationId, employeeId: row.employeeId, id: { not: id }, voidedAt: null, endedAt: null,
          }, select: { id: true } });
          await tx.stationClock.updateMany({ where: {
            stationId, employeeId: row.employeeId, clockOut: null, fuelShiftId: id,
          }, data: other ? { fuelShiftId: other.id } : { clockOut: now } });
        }
        if (kind === "invoice") {
          const paymentCount = await tx.fleetPayment.count({ where: { invoiceId: id, voidedAt: null } });
          ensure(!paymentCount, "Void linked payments before voiding this invoice.", 409);
          const shift = row.shiftId ? await tx.stationFuelShift.findUnique({ where: { id: row.shiftId } }) : null;
          ensure(!shift?.reconciledAt, "An invoice on a reconciled fuel shift requires a separate accounting adjustment.", 409);
        }
        if (kind === "transaction" && row.stockId) {
          const stock = await tx.stationStock.findUnique({ where: { id: row.stockId } });
          const direction = ["stock_in", "production"].includes(row.kind) ? -1 : 1;
          const quantity = stock.quantity + direction * row.quantity;
          ensure(quantity >= 0 && quantity <= 1000000000, "Voiding this entry would produce an invalid stock balance.", 409);
          await tx.stationStock.update({ where: { id: stock.id }, data: { quantity, archivedAt: quantity ? null : stock.archivedAt } });
        }
        await records.update({ where: { id }, data: { voidedAt: now } });
      }
      await tx.auditLog.create({ data: { userId: req.operator.id, action: `station.${kind}.${action}`, subject: id, detail: reason } });
    });
    send(res, { id });
  });
}
module.exports = { registerMaintenance };
