"use strict";

const meterLimit = 99999999999999;
const filled = value => value !== undefined && value !== null && value !== "";
const thousandths = value => value == null ? null : Math.round(Number(value) * 1000);
const litres = value => value == null ? null : value / 1000;
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });

function createNozzleService({ requireCondition: ensure, text, scaled, fuelTypes }) {
  const meter = (value, label) => scaled(value, 3, label, meterLimit);
  const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

  function nozzleFields(input) {
    const data = { name: text(input.name, "Nozzle name", 40) };
    if (filled(input.meter)) data.lastMeter = litres(meter(input.meter, "current meter reading"));
    return data;
  }

  function pumpFields(input) {
    ensure(fuelTypes.includes(input.fuelType), "Choose the pump's fuel type.");
    return { name: text(input.name, "Pump name"), fuelType: input.fuelType };
  }

  function newNozzleMeters(input) {
    const meters = Array.isArray(input.meters) ? input.meters : [];
    const count = input.nozzleCount === undefined ? Math.max(meters.length, 1) : Number(input.nozzleCount);
    ensure(Number.isInteger(count) && count >= 1 && count <= 12, "A pump needs between 1 and 12 nozzles.");
    return Array.from({ length: count }, (_, index) => meters[index]);
  }

  async function addNozzles(tx, stationId, pump, meters) {
    const existing = await tx.pumpNozzle.findMany({ where: { pumpId: pump.id }, select: { name: true } });
    const taken = new Set(existing.map(nozzle => nozzle.name));
    let index = 1;
    for (const value of meters) {
      while (taken.has(`N${index}`)) index++;
      const name = `N${index}`;
      taken.add(name);
      await tx.pumpNozzle.create({ data: { stationId, pumpId: pump.id, name, fuelType: pump.fuelType,
        lastMeter: filled(value) ? litres(meter(value, `starting meter for ${name}`)) : null } });
    }
  }

  function pumpScope(pumpId) {
    return { OR: [{ pumpId }, { nozzles: { some: { pumpId } } }] };
  }

  function shiftScope({ pumpId, fuelType }) {
    const rules = [
      ...(pumpId ? [pumpScope(pumpId)] : []),
      ...(fuelType ? [{ OR: [{ fuelType }, { nozzles: { some: { fuelType } } }] }] : []),
    ];
    return rules.length ? { AND: rules } : {};
  }

  async function pumpHasActiveShift(tx, stationId, pumpId) {
    return Boolean(await tx.stationFuelShift.count({ where: { stationId, voidedAt: null, reconciledAt: null, ...pumpScope(pumpId) } }) ||
      await tx.stationShiftNozzle.count({ where: { pumpId, shift: { stationId, closedAt: null } } }));
  }

  async function openLines(tx, pumps, body, prices) {
    const nozzles = await tx.pumpNozzle.findMany({ where: { pumpId: { in: pumps.map(pump => pump.id) }, archivedAt: null } });
    const ordered = [...pumps].sort((a, b) => byName(a.name, b.name));
    for (const pump of ordered) {
      ensure(nozzles.some(nozzle => nozzle.pumpId === pump.id), `${pump.name} has no nozzles. Add one under Pumps & nozzles.`, 409);
      ensure(prices[pump.fuelType]?.price, `Set the ${pump.fuelType} price under Fuel, Prices before opening a shift.`, 409);
    }
    const openings = record(body.openings);
    const gapNote = filled(body.gapNote) ? text(body.gapNote, "Reason for the meter difference", 300) : null;
    const lines = ordered.flatMap(pump => nozzles.filter(nozzle => nozzle.pumpId === pump.id).sort((a, b) => byName(a.name, b.name)).map(nozzle => {
      const known = thousandths(nozzle.lastMeter);
      const entered = filled(openings[nozzle.id]) ? meter(openings[nozzle.id], `opening meter for ${pump.name} ${nozzle.name}`) : known;
      const gap = known !== null && entered !== known;
      ensure(!gap || gapNote, `The opening meter for ${pump.name} ${nozzle.name} differs from its last closing meter (${litres(known)}). Enter a reason.`);
      return { pumpId: pump.id, pumpName: pump.name, nozzleId: nozzle.id, nozzleName: nozzle.name, fuelType: pump.fuelType,
        price: prices[pump.fuelType].price, discount: prices[pump.fuelType].discount, expectedOpening: litres(known), meterOpening: litres(entered), gapNote: gap ? gapNote : null };
    }));
    const types = fuelTypes.filter(type => ordered.some(pump => pump.fuelType === type));
    const distinct = [...new Set(lines.map(line => line.price))];
    return { lines, fuelType: types.join(" / "), price: distinct.length === 1 ? distinct[0] : null,
      pumpName: ordered.map(pump => pump.name).join(", ").slice(0, 191) };
  }

  async function closeLines(tx, shift, input) {
    const lines = (await tx.stationFuelShiftNozzle.findMany({ where: { shiftId: shift.id } }))
      .sort((a, b) => byName(a.pumpName, b.pumpName) || byName(a.nozzleName, b.nozzleName));
    if (!lines.length) return null;
    const entries = Array.isArray(input.nozzles) ? input.nozzles.map(record) : null;
    ensure(entries || lines.length === 1, "This shift covers several nozzles. Enter a reading for each nozzle.");
    const byNozzle = entries ? new Map(entries.map(entry => [entry.nozzleId, entry])) : new Map([[lines[0].nozzleId, input]]);
    ensure(!entries || entries.every(entry => lines.some(line => line.nozzleId === entry.nozzleId)),
      "A nozzle in this closeout is not part of the shift.");
    const readings = lines.map(line => {
      const label = `${line.pumpName} ${line.nozzleName}`;
      const entry = byNozzle.get(line.nozzleId);
      ensure(entry, `Enter the reading for ${label}.`);
      const fixed = thousandths(line.meterOpening);
      const given = filled(entry.opening) ? meter(entry.opening, `opening meter for ${label}`) : null;
      ensure(fixed === null || given === null || given === fixed, `The opening meter for ${label} was recorded when the shift opened (${litres(fixed)}).`);
      const opening = fixed ?? given;
      let closing, millilitres;
      if (filled(entry.closing)) {
        ensure(opening !== null, `Enter the opening meter for ${label}.`);
        closing = meter(entry.closing, `closing meter for ${label}`);
        ensure(closing >= opening, `The closing meter for ${label} must be at least its opening meter.`);
        millilitres = closing - opening;
      } else {
        millilitres = scaled(entry.litres, 3, `litres dispensed on ${label}`, 100000000);
        closing = opening === null ? null : opening + millilitres;
      }
      return { line, opening, closing, millilitres, expected: Math.round(millilitres * line.price / 1000),
        discount: Math.round(millilitres * line.discount / 1000) };
    });
    for (const reading of readings) await tx.stationFuelShiftNozzle.update({ where: { id: reading.line.id }, data: {
      meterOpening: litres(reading.opening), meterClosing: litres(reading.closing),
      millilitres: reading.millilitres, expected: reading.expected,
    } });
    const single = readings.length === 1 ? readings[0] : null;
    return {
      millilitres: readings.reduce((sum, reading) => sum + reading.millilitres, 0),
      expected: readings.reduce((sum, reading) => sum + reading.expected, 0),
      discount: readings.reduce((sum, reading) => sum + reading.discount, 0),
      meterOpening: single ? litres(single.opening) : null,
      meterClosing: single ? litres(single.closing) : null,
      snapshot: readings.map(({ line, opening, closing, millilitres, expected, discount }) => ({ pumpName: line.pumpName, nozzleId: line.nozzleId,
        nozzleName: line.nozzleName, fuelType: line.fuelType, price: line.price, discountPerLitre: line.discount, discount, meterOpening: litres(opening), meterClosing: litres(closing),
        millilitres, expected })),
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

  function register(router, { stationWrite, send }) {
    router.post("/stations/:stationId/pumps/:pumpId/settings", async (req, res) => {
      const pump = await stationWrite(req, async (tx, stationId) => {
        const current = await tx.stationPump.findFirst({ where: { id: req.params.pumpId, stationId, archivedAt: null } });
        ensure(current, "Pump not found in this station.", 404);
        const data = pumpFields(req.body);
        const adding = Array.isArray(req.body.addMeters) ? req.body.addMeters : [];
        ensure(adding.length <= 12, "Add at most 12 nozzles at a time.");
        if (data.fuelType !== current.fuelType || adding.length) {
          ensure(!await pumpHasActiveShift(tx, stationId, current.id), "Close this pump's shift before changing its fuel type or nozzles.", 409);
        }
        const updated = await tx.stationPump.update({ where: { id: current.id }, data });
        if (data.fuelType !== current.fuelType) await tx.pumpNozzle.updateMany({ where: { pumpId: current.id }, data: { fuelType: data.fuelType } });
        await addNozzles(tx, stationId, updated, adding);
        const active = await tx.pumpNozzle.count({ where: { pumpId: current.id, archivedAt: null } });
        ensure(active <= 12, "A pump can have at most 12 nozzles.");
        return tx.stationPump.findUnique({ where: { id: current.id }, include: { nozzles: { where: { archivedAt: null }, orderBy: { name: "asc" } } } });
      });
      send(res, pump);
    });
  }

  return { nozzleFields, pumpFields, newNozzleMeters, addNozzles, pumpScope, shiftScope, pumpHasActiveShift, openLines, closeLines, readingNozzle, register };
}

module.exports = { createNozzleService };
