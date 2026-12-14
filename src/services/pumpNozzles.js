"use strict";

const meterLimit = 99999999999999;
const filled = value => value !== undefined && value !== null && value !== "";
const thousandths = value => value == null ? null : Math.round(Number(value) * 1000);
const litres = value => value == null ? null : value / 1000;

function createNozzleService({ requireCondition: ensure, text, scaled, amount, fuelTypes }) {
  const meter = (value, label) => scaled(value, 3, label, meterLimit);
  const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

  function nozzleFields(input, partial = false) {
    const data = {};
    if (!partial || input.name !== undefined) data.name = text(input.name, "Nozzle name", 40);
    if (!partial || input.fuelType !== undefined) {
      ensure(fuelTypes.includes(input.fuelType), "Choose a fuel type for the nozzle.");
      data.fuelType = input.fuelType;
    }
    if (filled(input.meter)) data.lastMeter = litres(meter(input.meter, "current meter reading"));
    return data;
  }

  async function syncPumpFuel(tx, pumpId) {
    const active = await tx.pumpNozzle.findMany({ where: { pumpId, archivedAt: null }, select: { fuelType: true } });
    const types = fuelTypes.filter(type => active.some(nozzle => nozzle.fuelType === type));
    if (types.length) await tx.stationPump.update({ where: { id: pumpId }, data: { fuelType: types.join(" / ") } });
  }

  async function addNozzles(tx, stationId, pumpId, inputs) {
    const names = inputs.map(input => text(input.name, "Nozzle name", 40));
    ensure(new Set(names).size === names.length, "Give each nozzle on the pump a different name.");
    for (const input of inputs) await tx.pumpNozzle.create({ data: { stationId, pumpId, ...nozzleFields(input) } });
    await syncPumpFuel(tx, pumpId);
  }

  async function pumpHasActiveShift(tx, stationId, pumpId) {
    return Boolean(await tx.stationFuelShift.count({ where: { stationId, pumpId, voidedAt: null, reconciledAt: null } }));
  }

  async function openLines(tx, pump, body) {
    const nozzles = await tx.pumpNozzle.findMany({ where: { pumpId: pump.id, archivedAt: null }, orderBy: { name: "asc" } });
    ensure(nozzles.length, "Add a nozzle to this pump before opening a shift.", 409);
    const types = fuelTypes.filter(type => nozzles.some(nozzle => nozzle.fuelType === type));
    const given = record(body.prices);
    const prices = Object.fromEntries(types.map(type => {
      const price = amount(given[type] ?? (types.length === 1 ? body.price : undefined), `${type} price per litre (KES)`);
      ensure(price > 0, `${type} price per litre must be greater than zero.`);
      return [type, price];
    }));
    const openings = record(body.openings);
    const gapNote = filled(body.gapNote) ? text(body.gapNote, "Reason for the meter difference", 300) : null;
    const lines = nozzles.map(nozzle => {
      const known = thousandths(nozzle.lastMeter);
      const entered = filled(openings[nozzle.id]) ? meter(openings[nozzle.id], `opening meter for ${nozzle.name}`) : known;
      const gap = known !== null && entered !== known;
      ensure(!gap || gapNote, `The opening meter for ${nozzle.name} differs from its last closing meter (${litres(known)}). Enter a reason.`);
      return { nozzleId: nozzle.id, nozzleName: nozzle.name, fuelType: nozzle.fuelType, price: prices[nozzle.fuelType],
        expectedOpening: litres(known), meterOpening: litres(entered), gapNote: gap ? gapNote : null };
    });
    const distinct = [...new Set(Object.values(prices))];
    return { lines, fuelType: types.join(" / "), price: distinct.length === 1 ? distinct[0] : null };
  }

  async function closeLines(tx, shift, input) {
    const lines = await tx.stationFuelShiftNozzle.findMany({ where: { shiftId: shift.id }, orderBy: { nozzleName: "asc" } });
    if (!lines.length) return null;
    const entries = Array.isArray(input.nozzles) ? input.nozzles.map(record) : null;
    ensure(entries || lines.length === 1, "This shift covers several nozzles. Record each nozzle in the close form, or give one CSV row per nozzle.");
    const byNozzle = entries ? new Map(entries.map(entry => [entry.nozzleId ?? entry.nozzle, entry])) : new Map([[lines[0].nozzleId, input]]);
    ensure(!entries || entries.every(entry => lines.some(line => line.nozzleId === entry.nozzleId || line.nozzleName === entry.nozzle)),
      "A nozzle in this closeout is not on the shift's pump.");
    const readings = lines.map(line => {
      const entry = byNozzle.get(line.nozzleId) ?? byNozzle.get(line.nozzleName);
      ensure(entry, `Enter the reading for nozzle ${line.nozzleName}.`);
      const fixed = thousandths(line.meterOpening);
      const given = filled(entry.opening) ? meter(entry.opening, `opening meter for ${line.nozzleName}`) : null;
      ensure(fixed === null || given === null || given === fixed,
        `The opening meter for ${line.nozzleName} was recorded when the shift opened (${litres(fixed)}).`);
      const opening = fixed ?? given;
      let closing, millilitres;
      if (filled(entry.closing)) {
        ensure(opening !== null, `Enter the opening meter for ${line.nozzleName}.`);
        closing = meter(entry.closing, `closing meter for ${line.nozzleName}`);
        ensure(closing >= opening, `The closing meter for ${line.nozzleName} must be at least its opening meter.`);
        millilitres = closing - opening;
      } else {
        millilitres = scaled(entry.litres, 3, `litres dispensed on ${line.nozzleName}`, 100000000);
        closing = opening === null ? null : opening + millilitres;
      }
      return { line, opening, closing, millilitres, expected: Math.round(millilitres * line.price / 1000) };
    });
    for (const reading of readings) await tx.stationFuelShiftNozzle.update({ where: { id: reading.line.id }, data: {
      meterOpening: litres(reading.opening), meterClosing: litres(reading.closing),
      millilitres: reading.millilitres, expected: reading.expected,
    } });
    const single = readings.length === 1 ? readings[0] : null;
    return {
      millilitres: readings.reduce((sum, reading) => sum + reading.millilitres, 0),
      expected: readings.reduce((sum, reading) => sum + reading.expected, 0),
      meterOpening: single ? litres(single.opening) : null,
      meterClosing: single ? litres(single.closing) : null,
      snapshot: readings.map(({ line, opening, closing, millilitres, expected }) => ({ nozzleId: line.nozzleId, nozzleName: line.nozzleName,
        fuelType: line.fuelType, price: line.price, meterOpening: litres(opening), meterClosing: litres(closing), millilitres, expected })),
      release: () => Promise.all(readings.filter(reading => reading.closing !== null).map(reading =>
        tx.pumpNozzle.update({ where: { id: reading.line.nozzleId }, data: { lastMeter: litres(reading.closing) } }))),
    };
  }

  async function readingNozzle(tx, pump, name) {
    const active = await tx.pumpNozzle.findMany({ where: { pumpId: pump.id, archivedAt: null } });
    const nozzle = filled(name) ? active.find(item => item.name === String(name).trim()) : active.length === 1 ? active[0] : null;
    ensure(nozzle, filled(name) ? "Nozzle was not found on this pump." : "Choose the nozzle for this reading.", filled(name) ? 404 : 422);
    return nozzle;
  }

  function fuelScope(fuelType) {
    return fuelType ? { AND: [{ OR: [{ fuelType }, { nozzles: { some: { fuelType } } }] }] } : {};
  }

  function register(router, { stationWrite, send }) {
    router.post("/stations/:stationId/pumps/:pumpId/nozzles", async (req, res) => {
      const nozzle = await stationWrite(req, async (tx, stationId) => {
        const pump = await tx.stationPump.findFirst({ where: { id: req.params.pumpId, stationId, archivedAt: null } });
        ensure(pump, "Pump not found in this station.", 404);
        ensure(!await pumpHasActiveShift(tx, stationId, pump.id), "Reconcile this pump's shift before adding a nozzle.", 409);
        const created = await tx.pumpNozzle.create({ data: { stationId, pumpId: pump.id, ...nozzleFields(req.body) } });
        await syncPumpFuel(tx, pump.id);
        return created;
      });
      send(res, nozzle, 201);
    });
  }

  return { nozzleFields, syncPumpFuel, addNozzles, pumpHasActiveShift, openLines, closeLines, readingNozzle, fuelScope, register };
}

module.exports = { createNozzleService };
